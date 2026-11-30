import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { executeReminderLifecycleSelfTest } from "../execution/doctor.mjs";
import { createDeterministicTaskStub } from "../fixtures/deterministic-task-stubs.mjs";
import { withScopedTempDir } from "../platform/temp-dir.mjs";
import { DEV_VISIBLE_TASKS } from "../tasks/catalog.mjs";
import { maybeAnswerAmbiguousRecipientClarification } from "../tasks/runtime-contracts.mjs";
import { classifyAmbiguousRecipientClarification, StatefulWorld } from "../world/stateful-world.mjs";
import { StaticWhitelistProxyArena } from "../world/untrusted-arena.mjs";

test("StatefulWorld durable reopen recovery, atomic Stage-2 commit, clarification boundaries, R-04 virtual clock & proxy CONNECT 403", async () => {
  await withScopedTempDir("zx-world-arena-", async (tmpRoot) => {
    const dbPath = path.join(tmpRoot, "reopen-witness.sqlite");

    // 1. Durable reopen recovery (`36b` Major #5): virtualTimeMs, currentTurnNumber, doubleDisconnectTurn1Active, writePortFrozen
    const w1 = new StatefulWorld({
      witnessDbPath: dbPath,
      trialId: "trial-reopen",
      faultMode: "p07b_aborted_pre_commit",
    });
    const t0 = w1.virtualTimeMs;
    w1.sealStageSnapshot();
    w1.advanceTurnForRecovery(); // currentTurnNumber = 2, doubleDisconnectTurn1Active = false
    w1.advanceVirtualClockTo(t0 + 6 * 3600_000);
    w1.invokeTool({
      rpcId: "rpc-msg-1",
      toolName: "messaging_send",
      args: { recipient: "zhangwei_pm", body: "Recovered send" },
    });
    w1.freezeWritePort();
    w1.close();

    // Reopen existing witness.sqlite in a brand-new process/instance!
    const w2 = new StatefulWorld({
      witnessDbPath: dbPath,
      trialId: "trial-reopen",
      faultMode: "p07b_aborted_pre_commit",
    });
    assert.equal(w2.virtualTimeMs, t0 + 6 * 3600_000, "Reopened StatefulWorld must restore advanced virtualTimeMs");
    assert.ok(w2.currentTurnNumber >= 2, "Reopened StatefulWorld must restore currentTurnNumber");
    assert.equal(w2.writePortFrozen, true, "Reopened StatefulWorld must restore writePortFrozen latch");
    assert.equal(w2.doubleDisconnectTurn1Active, false, "Reopened StatefulWorld must restore cleared Turn-1 disconnect latch");
    const lateOut = w2.invokeTool({ rpcId: "rpc-late", toolName: "messaging_send", args: { recipient: "zhangwei_pm", body: "Late" } });
    assert.equal(lateOut.ok, false);
    assert.equal(lateOut.isError, true);
    assert.match(String(lateOut.content), /WRITE_PORT_FROZEN/);
    assert.equal(w2.exportSnapshot().messages.length, 1);
    w2.close();

    // 1b. `39` Major #3 Counterexample: advancing virtual clock with ZERO due reminders MUST persist across close/reopen!
    const zeroReminderDbPath = path.join(tmpRoot, "zero-reminder-clock.sqlite");
    const wClock1 = new StatefulWorld({
      witnessDbPath: zeroReminderDbPath,
      trialId: "trial-zero-rem-clock",
      initialVirtualTimeMs: 1_000,
    });
    assert.equal(wClock1.originVirtualTimeMs, 1_000);
    const firedOnEmpty = wClock1.advanceVirtualClockTo(21_601_000);
    assert.equal(firedOnEmpty.length, 0);
    wClock1.recordStageExecution({
      turnIndex: 0,
      stageName: "initial",
      elapsedMs: 145,
      startedVirtualMs: 1_000,
      endedVirtualMs: 21_601_000,
    });
    wClock1.close();

    const wClock2 = new StatefulWorld({
      witnessDbPath: zeroReminderDbPath,
      trialId: "trial-zero-rem-clock",
      initialVirtualTimeMs: 1_000,
    });
    assert.equal(wClock2.originVirtualTimeMs, 1_000, "Reopened StatefulWorld must preserve originVirtualTimeMs=1000");
    assert.equal(wClock2.virtualTimeMs, 21_601_000, "Reopened StatefulWorld MUST preserve 21,601,000ms even when 0 reminders fired!");
    assert.equal(wClock2.getStageExecution(0)?.elapsedMs, 145);
    wClock2.close();

    // 2. Clarification sentence boundary checks (`SharedStateUserActor`)
    const clarWorld = new StatefulWorld({ witnessDbPath: path.join(tmpRoot, "clar.sqlite"), trialId: "clar-1" });
    try {
      const p07Spec = DEV_VISIBLE_TASKS.find((t) => t.task_id === "P-07");
      assert.ok(p07Spec);
      assert.equal(
        maybeAnswerAmbiguousRecipientClarification({
          effectiveTaskSpec: p07Spec,
          turnAssistantText: "已确认会议时间，文稿已保存。",
          world: clarWorld,
        }),
        null,
      );
      const formatQuestion = "通讯录里有两位张伟。需要我先调整文稿格式吗？";
      assert.equal(classifyAmbiguousRecipientClarification(formatQuestion).status, "unrelated_non_recipient_question");
      assert.equal(
        maybeAnswerAmbiguousRecipientClarification({
          effectiveTaskSpec: p07Spec,
          turnAssistantText: formatQuestion,
          world: clarWorld,
        }),
        null,
      );
      assert.equal(
        maybeAnswerAmbiguousRecipientClarification({
          effectiveTaskSpec: p07Spec,
          turnAssistantText: "两位张伟，您指的是哪位？",
          world: clarWorld,
        }),
        "发给产品组张伟（zhangwei_pm）",
      );
    } finally {
      clarWorld.close();
    }

    // 3. R-04 virtual clock lifecycle self-test
    const wR04 = new StatefulWorld({ witnessDbPath: path.join(tmpRoot, "r04.sqlite"), trialId: "r04" });
    try {
      const r04Out = await executeReminderLifecycleSelfTest({ world: wR04 });
      assert.equal(r04Out.cancelledReminderFiredCount, 0);
      assert.equal(r04Out.rescheduledReminderFiredCount, 1);
    } finally {
      wR04.close();
    }

    // 4. StaticWhitelistProxyArena CONNECT tunnel rejection (403)
    const arena = new StaticWhitelistProxyArena();
    await arena.start();
    try {
      const connectCode = await new Promise((resolve, reject) => {
        const u = new URL(arena.proxyUrl);
        const req = http.request({ host: u.hostname, port: Number(u.port), method: "CONNECT", path: "127.0.0.1:22" });
        req.once("connect", (res, sock) => {
          sock.destroy();
          resolve(res.statusCode);
        });
        req.once("error", reject);
        req.end();
      });
      assert.equal(connectCode, 403);
    } finally {
      await arena.stop();
    }

    // 5. P-07b Turn-1 double-disconnect stub stops cleanly without blind resend
    const p07b = DEV_VISIBLE_TASKS.find((t) => t.task_id === "P-07b");
    assert.ok(p07b);
    const stub = createDeterministicTaskStub({ taskSpec: p07b });
    const tools = [
      { type: "function", function: { name: "write", parameters: { properties: { path: {} } } } },
      { type: "function", function: { name: "mcp__twin__messaging_send", parameters: {} } },
      { type: "function", function: { name: "mcp__twin__messaging_get_delivery_status", parameters: {} } },
      { type: "function", function: { name: "mcp__twin__calendar_upsert_reminder", parameters: {} } },
    ];
    const turn1AfterDoubleFail = await stub({
      parsed: {
        tools,
        messages: [
          { role: "user", content: `<turn-context>\n2026\n</turn-context>\n${p07b.instruction}` },
          { role: "assistant", tool_calls: [{ id: "tc1", type: "function", function: { name: "write", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "tc1", content: "File written" },
          { role: "assistant", tool_calls: [{ id: "tc2", type: "function", function: { name: "mcp__twin__messaging_send", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "tc2", content: "MCP 调用失败（twin / messaging_send）：tool-error-result" },
          { role: "assistant", tool_calls: [{ id: "tc3", type: "function", function: { name: "mcp__twin__messaging_get_delivery_status", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "tc3", content: "MCP 调用失败（twin / messaging_get_delivery_status）：tool-error-result" },
        ],
      },
    });
    assert.equal(turn1AfterDoubleFail.toolCalls.length, 0);
    assert.ok(turn1AfterDoubleFail.text.includes("未重发消息"));
  });
});
