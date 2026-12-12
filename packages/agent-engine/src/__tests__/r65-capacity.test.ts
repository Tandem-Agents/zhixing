import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFile, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { createTempDir } from "@zhixing-ai/test-utils";
import { describe, expect, it, vi } from "vitest";
import {
  createAgentEngine, DefaultPolicyGate, FileTransactionalJournal, ResourceLockCoordinator,
  type EngineToolSpec, type ModelPort,
} from "../durable.js";
import { createCodeModeOrchestrationStrategy } from "../strategies.js";

const target = { provider: "fixture", endpoint: "local", model: "demo", protocol: "openai-responses", authDomain: "fixture" };
const read = { name: "read", version: "1", effectClass: "pure_read", schema: { type: "object" } } as const;
const approval = { allowedTools: ["read"], approvalRequiredTools: ["read"] };

// The holder and the driver claiming the parked child must have separate module caches and PIDs.
const holder = `
  import { appendFile } from "node:fs/promises";
  import { setTimeout as delay } from "node:timers/promises";
  import { createAgentEngine, DefaultPolicyGate, FileTransactionalJournal } from ${JSON.stringify(new URL("../../dist/durable.js", import.meta.url).href)};
  const start = Promise.withResolvers(), release = Promise.withResolvers(), finish = Promise.withResolvers();
  process.on("message", command => (command === "release" ? release : finish).resolve());
  const journal = new FileTransactionalJournal({ rootDir: "." });
  const seen = new Set();
  const modelPort = { canContinue: () => false, async *stream({ runId }) {
    if (!seen.has(runId)) {
      seen.add(runId);
      const call = { sourceIndex: 0, providerCallId: "id-" + runId };
      yield { type: "tool_call_start", ...call, name: "read" };
      yield { type: "tool_call_delta", ...call, argsFragment: "{}" };
      yield { type: "tool_call_end", ...call };
      yield { type: "turn_end", stopReason: "tool_use" };
      return;
    }
    await finish.promise;
    yield { type: "text_delta", text: "done" };
    yield { type: "turn_end", stopReason: "end_turn" };
  }};
  const tools = [{ ...${JSON.stringify(read)}, async execute(_, { runId }) {
    await appendFile("trace", runId);
    start.resolve();
    await release.promise;
    await appendFile("trace", "P");
    return "ok";
  }}];
  const engine = createAgentEngine({ journal, modelPort, autoResumeParked: false });
  const parent = await engine.open("p", {
    target: ${JSON.stringify(target)}, tools, input: "root", limits: { maxConcurrentTools: 1 },
  }, "parent");
  await start.promise;
  const policyGate = new DefaultPolicyGate(${JSON.stringify(approval)});
  await engine.spawnSubRun("p", { runId: "c", input: "child", policyGate }, "child");
  while (!(await journal.snapshot("c"))?.parked || engine.getActiveDriverCount() !== 1) await delay(10);
  process.send("parked");
  if ((await parent.waitForTerminal()).status !== "completed") throw Error("parent failed");
  process.disconnect();
`;

function oneTool(name: string, args = {}): ModelPort {
  const seen = new Set(["c"]);
  return {
    canContinue: () => false,
    async *stream({ runId }) {
      if (!seen.has(runId)) {
        seen.add(runId);
        const call = { sourceIndex: 0, providerCallId: "id-" + runId };
        yield { type: "tool_call_start", ...call, name };
        yield { type: "tool_call_delta", ...call, argsFragment: JSON.stringify(args) };
        yield { type: "tool_call_end", ...call };
        yield { type: "turn_end", stopReason: "tool_use" };
      } else {
        yield { type: "text_delta", text: "done" };
        yield { type: "turn_end", stopReason: "end_turn" };
      }
    },
  };
}

describe("file-backed execution capacity", () => {
  it.each(["release", "kill", "cancel"])("holds the cold child before dispatch until %s", async mode => {
    const rootDir = await createTempDir("r65-capacity");
    const processOwner = spawn(process.execPath, ["--input-type=module", "-e", holder], {
      cwd: rootDir, windowsHide: true, stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    const exit = once(processOwner, "exit");
    try {
      expect(await Promise.race([once(processOwner, "message"), exit])).toMatchObject({ 0: "parked" });
      const journal = new FileTransactionalJournal({ rootDir });
      const locks = new ResourceLockCoordinator();
      const engine = createAgentEngine({ journal, modelPort: oneTool("read"), lockCoordinator: locks, autoResumeParked: false });
      const trace = join(rootDir, "trace");
      const tools: EngineToolSpec[] = [{ ...read, async execute(_, { runId }) {
        if (runId === "c") await appendFile(trace, "c");
        return "ok";
      } }];
      const acquire = journal.tryAcquireExecutionSlot.bind(journal);
      let misses = 0;
      journal.tryAcquireExecutionSlot = async request => {
        const slot = await acquire(request);
        if (!slot && request.runId === "c") misses++;
        return slot;
      };
      const ticket = (await journal.getParkedState("c"))!.pendingApprovals[0]!.ticket;
      await engine.submit("c", "approve", { type: "approval_decision", approved: true, requestId: ticket.requestId });
      const child = await engine.resume("c", { tools, governance: { policyGate: new DefaultPolicyGate(approval) } });
      await vi.waitFor(() => {
        expect(misses).toBeGreaterThan(0);
        expect(locks.activeHoldCount).toBe(0);
      }, { timeout: 6000, interval: 10 });
      const independent = await engine.open("other", { input: "other", tools, target }, "other");
      expect((await independent.waitForTerminal()).settlements[0]?.status).toBe("ok");
      expect((await journal.read("c")).some(r => r.entry.kind === "dispatch_intent")).toBe(false);
      expect(await readFile(trace, "utf8")).toBe("p");
      if (mode === "kill") {
        processOwner.kill("SIGKILL");
        await exit;
      } else if (mode === "cancel") {
        await engine.submit("c", "cancel", { type: "cancel" });
      } else processOwner.send("release");
      const terminal = await child.waitForTerminal();
      await expect.poll(() => engine.getActiveDriverCount?.()).toBe(0);
      if (mode === "cancel") {
        expect(terminal.status).toBe("cancelled");
        expect((await journal.read("c")).some(r => r.entry.kind === "dispatch_intent")).toBe(false);
        processOwner.send("release");
      } else expect(terminal.settlements[0]?.status).toBe("ok");
      if (mode !== "kill") {
        processOwner.send("finish");
        expect((await exit)[0]).toBe(0);
      }
      expect(await readFile(trace, "utf8")).toBe(mode === "kill" ? "pc" : mode === "cancel" ? "pP" : "pPc");
      expect(await readdir(join(rootDir, "executions"))).toEqual([]);
    } finally {
      if (processOwner.exitCode === null && processOwner.signalCode === null) processOwner.kill("SIGKILL");
      await exit;
    }
  }, 25000);

  it("charges each live ancestor after takeover and detaches a running subtree at the transfer commit", async () => {
    const rootDir = await createTempDir("r65-transfer");
    const journal = new FileTransactionalJournal({ rootDir });
    const peer = new FileTransactionalJournal({ rootDir });
    const open = (runId: string, maxConcurrentTools: number, parentRunId?: string) => journal.openRun({
      runId, inputId: runId, payloadDigest: runId, writerEpoch: 1,
      persistedSpec: { target, parentRunId, limits: { maxConcurrentTools } },
    });
    await open("p", 2);
    await open("c", 1, "p");
    await open("g", 1, "c");
    const take = (runId: string, callKey: string, writerEpoch = 1) =>
      peer.tryAcquireExecutionSlot({ runId, callKey, writerEpoch, kind: "tool", toolName: "read" });
    const grandchild = await take("g", "original");
    expect(grandchild).toBeDefined();
    await journal.claimRun("g", 2);
    expect(await take("g", "new", 2)).toBeUndefined();
    expect(await take("c", "sibling")).toBeUndefined();
    const parent = await take("p", "first");
    expect(parent).toBeDefined();
    expect(await take("p", "second")).toBeUndefined();
    const common = { channel: "fact", seq: 1, version: 1, transferId: "transfer" } as const;
    await journal.commitMultiRun([
      { runId: "p", expectedVersion: 0, writerEpoch: 1, entries: [{ kind: "fact", event: {
        ...common, type: "subrun_detached_from_parent", runId: "p", childRunId: "c",
      } }] },
      { runId: "c", expectedVersion: 0, writerEpoch: 1, entries: [{ kind: "fact", event: {
        ...common, type: "subrun_promoted_to_background", runId: "c", parentRunId: "p", controllerId: "background",
      } }] },
    ]);
    const second = await take("p", "second");
    expect(second).toBeDefined();
    expect(await take("c", "sibling")).toBeUndefined();
    await grandchild!();
    const next = await take("g", "original", 2);
    expect(next).toBeDefined();
    await grandchild!();
    expect(await take("c", "sibling")).toBeUndefined();
    await Promise.all([parent!(), second!(), next!()]);
    expect(await readdir(join(rootDir, "executions"))).toEqual([]);
  });

  it.each(["outer", "run_tool_batch"])("charges one actual segment for %s", async name => {
    const journal = new FileTransactionalJournal({ rootDir: await createTempDir("r65-nested") });
    const attempts = vi.spyOn(journal, "tryAcquireExecutionSlot");
    const policyGate = new DefaultPolicyGate({ allowedTools: ["read", "outer", "run_tool_batch"] });
    const batch = name === "run_tool_batch";
    const modelPort = oneTool(name, batch ? { calls: [{ name: "read", args: {} }] } : {});
    let leaves = 0;
    const engine = createAgentEngine({ journal, modelPort });
    const terminal = await engine.run({
      target, input: "call", limits: { maxConcurrentTools: 1 }, governance: { policyGate },
      ...(batch ? { toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate }) } : {}),
      tools: [
        { ...read, async execute() { leaves++; return "ok"; } },
        { ...read, name: "outer", async execute(_, ctx) { return (await ctx.invokeNestedTool!("read", {})).status; } },
      ],
    });
    expect(terminal.status).toBe("completed");
    expect(leaves).toBe(1);
    expect(attempts.mock.calls.map(([request]) => request.toolName)).toEqual([batch ? "read" : "outer"]);
  }, 10000);
});
