import { readFile, writeFile } from "node:fs/promises";
import { createTempDir } from "@zhixing-ai/test-utils";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAgentEngine, FileTransactionalJournal, MemoryJournal, serializeRunSpecHeader,
  type EngineToolSpec, type JournalPort, type ModelPort, type PolicyGate,
} from "../durable.js";

const target = { provider: "local", endpoint: "fixture", authDomain: "test", protocol: "openai-responses", model: "fake" };
const note = { type: "append_input", parts: [{ type: "text", text: "extra note" }] } as const;

describe("checkpoint scheduling and foreground ownership", () => {
  let rootDir: string;
  beforeEach(async () => { rootDir = await createTempDir("checkpoint-wake"); });

  async function parkedRun(autoResumeParked: boolean, narrow = false, expires = 60000) {
    const journal = new FileTransactionalJournal({ rootDir });
    const port: JournalPort = narrow ? new Proxy(journal, {
      get(t, k) {
        if (k === "claimRun") return undefined;
        const f = Reflect.get(t, k);
        return typeof f === "function" ? f.bind(t) : f;
      },
    }) : journal;
    const deliveries: boolean[] = [];
    const modelPort: ModelPort = {
      canContinue: () => false,
      async *stream(request) {
        deliveries.push(JSON.stringify(request.messages).includes("extra note"));
        if (deliveries.length === 1) {
          yield { type: "tool_call_start", sourceIndex: 0, providerCallId: "p", name: "read" };
          yield { type: "tool_call_delta", sourceIndex: 0, providerCallId: "p", argsFragment: "{}" };
          yield { type: "tool_call_end", sourceIndex: 0, providerCallId: "p" };
          yield { type: "turn_end", stopReason: "tool_use" };
        } else {
          yield { type: "text_delta", text: "done" };
          yield { type: "turn_end", stopReason: "end_turn" };
        }
      },
    };
    const execute = vi.fn(async () => "data");
    const tools: EngineToolSpec[] = [{ name: "read", version: "1", effectClass: "pure_read", schema: { type: "object" }, execute }];
    const policyGate: PolicyGate = {
      authorize(c) {
        return { decision: "require_approval", policyRev: "1", ticket: {
          requestId: "ticket", subject: "fixture", toolName: c.toolName, toolVersion: c.toolVersion,
          effectClass: c.effectClass, targetResources: c.targetResources, argsDigest: c.argsDigest,
          requiresCrossRestartDurability: true, deadlineMs: Date.now() + expires,
        } };
      },
      reauthorizeOnAcquire: () => ({ decision: "allow", policyRev: "1" }),
    };
    const engine = createAgentEngine({ journal: port, modelPort, autoResumeParked });
    const spec = { tools, governance: { policyGate } };
    const handle = await engine.open("r", { target, input: "task", ...spec }, "input");
    const parked = (epoch: number) => vi.waitFor(async () => {
      const snap = await journal.snapshot("r");
      expect(snap).toMatchObject({ parked: true, writerEpoch: epoch });
      // A claim advances writerEpoch before the new driver has re-parked. Wait for
      // the actual checkpoint fact, not that transient claim/activation gap.
      expect(snap!.facts.filter(f => f.type === "run_parked")).toHaveLength(epoch);
      expect(engine.getActiveDriverCount?.()).toBe(0);
    }, { timeout: 4000, interval: 15 });
    await parked(1);
    return { spec, journal, engine, execute, deliveries, handle, parked };
  }

  it.each([false, true])("consumes a wake once without consuming its input (narrow=%s)", async narrow => {
    const { engine, journal, spec, execute, deliveries, parked } = await parkedRun(false, narrow);
    const scan = async () => (await engine.scanRunnable()).runIds;
    expect(await scan()).toEqual([]);
    await engine.submit("r", "note", note);
    expect(await scan()).toEqual(["r"]);
    await engine.resume("r", spec);
    await parked(2);
    await journal.compactRun("r");
    expect(await scan()).toEqual([]);
    await engine.submit("r", "note", note);
    // An earlier on-disk index considered any pending input sufficient.
    const file = join(rootDir, "runnable-index.json");
    const index = JSON.parse(await readFile(file, "utf8"));
    index.runs.r = { runId: "r", ready: true, status: "parked", hasUnconsumedInput: true };
    await writeFile(file, JSON.stringify(index));
    const fresh = new FileTransactionalJournal({ rootDir });
    expect((await fresh.scanRunnable()).runIds).toEqual([]);
    expect((await fresh.snapshot("r"))?.writerEpoch).toBe(2);
    expect(execute).not.toHaveBeenCalled();
    await engine.submit("r", "approval", { type: "approval_decision", requestId: "ticket", approved: true });
    expect(await scan()).toEqual(["r"]);
    const result = await (await engine.resume("r", spec)).waitForTerminal();
    expect(result.status).toBe("completed");
    expect(execute).toHaveBeenCalledOnce();
    expect(deliveries).toEqual([false, true]);
    expect((await journal.snapshot("r"))?.items.filter(x => x.kind === "user_input" && x.commandId === "note")).toHaveLength(1);
    expect(await scan()).toEqual([]);
  }, 15000);

  it("automatically re-parks once per fresh input and wakes on cancellation", async () => {
    const { engine, journal, parked, execute, handle } = await parkedRun(true);
    for (const epoch of [2, 3]) {
      await engine.submit("r", "extra-" + epoch, note);
      await parked(epoch);
      expect((await journal.scanRunnable()).runIds).toEqual([]);
    }
    await engine.submit("r", "stop", { type: "cancel" });
    expect((await handle.waitForTerminal()).status).toBe("cancelled");
    expect(execute).not.toHaveBeenCalled();
  }, 15000);

  it("wakes on the approval deadline without a new journal version", async () => {
    const { handle, execute } = await parkedRun(true, false, 550);
    const result = await handle.waitForTerminal();
    expect(result.settlements[0]?.notStartedReason).toBe("approval_expired");
    expect(execute).not.toHaveBeenCalled();
  }, 7000);

  it("blocks model and tool starts at a committed ancestor cancellation, but not past a prior promotion", async () => {
    for (const j of [new MemoryJournal(), new FileTransactionalJournal({ rootDir })]) {
      for (const [runId, parentRunId] of [["p"], ["c", "p"], ["g", "c"], ["b", "p"]] as const) {
        await j.openRun({ runId, inputId: runId, payloadDigest: runId, writerEpoch: 1,
          persistedSpec: serializeRunSpecHeader({ target, input: runId, ...(parentRunId ? { parentRunId } : {}) }) });
      }
      await j.append("b", 0, 1, [{ kind: "fact", event: { channel: "fact", type: "subrun_promoted_to_background",
        runId: "b", version: 1, seq: 1, transferId: "transfer", parentRunId: "p", controllerId: "owner", allowedTools: ["read"] } }]);
      await j.append("p", 0, 1, [{ kind: "fact", event: {
        channel: "fact", type: "cancel_accepted", runId: "p", version: 1, seq: 1, commandId: "stop",
      } }]);
      const begin = vi.fn();
      for (const kind of ["model", "tool"] as const) {
        const start = async (runId: string) => j.admitStart({ runId, writerEpoch: 1, kind, toolName: "read" }, begin);
        for (const id of ["c", "g"]) await expect(start(id)).rejects.toMatchObject({reason: "cancelled_before_dispatch"});
        await start("b");
      }
      expect(begin).toHaveBeenCalledTimes(2);
    }
  });
});
