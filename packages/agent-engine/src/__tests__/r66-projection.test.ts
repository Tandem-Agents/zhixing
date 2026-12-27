import { createTempDir } from "@zhixing-ai/test-utils";
import { SendViewProjector } from "../projector.js";
import { describe, expect, it, vi } from "vitest";
import {
  createAgentEngine, DefaultPolicyGate, FileTransactionalJournal, MemoryJournal,
  type EngineToolSpec, type ForegroundResult, type ModelPort, type ModelStreamFrame,
} from "../durable.js";

const target = { provider: "fixture", endpoint: "local", authDomain: "test", protocol: "openai-responses", model: "m" };
const base = { version: "1", schema: { type: "object" }, conflictDomain: "report", effectClass: "pure_read" } as const;
const usage = { totalInputTokens: 4, uncachedInputTokens: 3, cacheReadTokens: 1, cacheWriteTokens: 0,
  outputTokens: 2, authoritative: true };

it("does not encode metrics or heuristic estimates on measured steps and shares full and sent bytes", async () => {
  const prefix = "warm-prefix-" + "中".repeat(8192);
  const count = Buffer.byteLength;
  let encodings = 0;
  const bytes = vi.spyOn(Buffer, "byteLength").mockImplementation((input, encoding) => {
    if (typeof input === "string" && input.includes(prefix)) encodings++;
    return count(input, encoding);
  });
  try {
    const projector = new SendViewProjector();
    const measured: number[] = [];
    const modelPort = { ...model("leaf"), countInputTokensUpperBound: () => 40000 };
    const view = projector.project({
      items: [{ kind: "user_input", seq: 1, parts: [{ type: "text", text: prefix }], commandId: "u" }],
      target, branchId: "b", catalogRev: "c", policyRev: "p", modelPort, lossyModalityPolicy: "reject",
    });
    expect(view.metrics.usedContinuation).toBe(false);
    expect(encodings).toBe(0);
    expect(view.metrics.transmittedBytes).toBe(view.metrics.fullProjectedBytes);
    expect(view.metrics.savedBytesRatio).toBe(0);
    expect(view.estimatedInputTokens).toBe(Math.ceil(view.metrics.fullProjectedBytes / 4));
    expect(view.metrics.prefixDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(encodings).toBe(1);
    const engine = createAgentEngine({ modelPort });
    const run = await engine.open("child", {
      input: prefix, target, tools: [{ ...base, name: "read", async execute() { return "done"; } }],
      contextTransform: { id: "measured-preview", beforeModelStep: async ctx => { measured.push(ctx.estimatedInputTokens); } },
    }, "i");
    expect((await run.waitForTerminal()).status).toBe("completed");
    expect(measured).toEqual([40000, 40000]);
    expect(encodings).toBe(1);
  } finally { bytes.mockRestore(); }
});

it("meters the real request after an items-only transform admits a new input", async () => {
  const sends: string[] = [], steps: number[] = [];
  const engine = createAgentEngine({ modelPort: {
    ...model("answer"), countInputTokensUpperBound(req) {
      sends.push(JSON.stringify(req.messages));
      return 40000;
    },
  } });
  const run = await engine.open("items", { target, input: "opening", contextTransform: {
    id: "inbox", async beforeProjection(ctx) {
      expect(ctx).not.toHaveProperty("estimatedInputTokens");
      expect(ctx).not.toHaveProperty("basePrefixDigest");
      steps.push(ctx.step);
      await engine.submit("items", "late", { type: "steer", parts: [{ type: "text", text: "changed" }] });
    },
  } }, "i");
  expect((await run.waitForTerminal()).status).toBe("completed");
  expect(steps).toEqual([1]);
  expect(sends).toHaveLength(1);
  expect(sends[0]).toContain("changed");
  expect((await engine.submit("items", "late", { type: "steer", parts: [{ type: "text", text: "changed" }] })).status).toBe("consumed");
});

function model(mode: "answer" | "fail" | "leaf", returned: string[] = []): ModelPort {
  const seen = new Set<string>();
  return {
    canContinue: () => false,
    async *stream(req): AsyncIterable<ModelStreamFrame> {
      const parent = req.runId === "p";
      if (!parent && mode === "fail") {
        yield { type: "stream_error", error: new Error("private failure"), retryable: false };
        return;
      }
      if (seen.has(req.runId) || (!parent && mode === "answer")) {
        if (parent) returned.push(JSON.stringify(req.messages));
        yield { type: "text_delta", text: parent ? "done" : "private answer" };
        yield { type: "turn_end", stopReason: "end_turn", usage };
        return;
      }
      seen.add(req.runId);
      const call = { sourceIndex: 0, providerCallId: "report-1" };
      yield { type: "tool_call_start", ...call, name: parent ? "delegate" : "read" };
      yield { type: "tool_call_delta", ...call, argsFragment: parent ? '{"topic":"cost"}' : "{}" };
      yield { type: "tool_call_end", ...call };
      yield { type: "turn_end", stopReason: "tool_use" };
    },
  };
}

function delegate(projectForegroundResult?: EngineToolSpec["projectForegroundResult"]): EngineToolSpec {
  return { ...base, name: "delegate", executionMode: "foreground", projectForegroundResult,
    execute: async () => ({ kind: "delegate", input: "review" }) };
}

describe("trusted foreground result projection", () => {
  it("passes immutable evidence, freezes registration and limits only the projected text", async () => {
    const returned: string[] = [];
    const engine = createAgentEngine({ journal: new MemoryJournal(), modelPort: model("answer", returned) });
    const format = vi.fn((result: ForegroundResult) => result.args.topic + ":" + result.usage.outputTokens + "汉");
    const tool = { ...delegate(format), maxOutputBytes: 7 };
    const handle = await engine.open("p", { target, input: "start", tools: [tool] }, "i");
    tool.projectForegroundResult = () => "replaced";
    const result = await handle.waitForTerminal();
    expect(format).toHaveBeenCalledTimes(1);
    const evidence = format.mock.calls[0]![0];
    expect(evidence).toMatchObject({ args: { topic: "cost" }, providerCallId: "report-1", status: "completed",
      finalOutputText: "private answer", usage, toolUses: 0, durationMs: expect.any(Number) });
    expect([evidence, evidence.args, evidence.usage].every(Object.isFrozen)).toBe(true);
    expect(evidence).not.toHaveProperty("settlements");
    expect(result.settlements).toMatchObject([{ status: "ok", isError: false,
      content: [{ text: "cost:2" }], outputTruncated: true, totalOutputBytes: 9 }]);
    expect(returned[0]).toContain("cost:2");
    expect(returned[0]).not.toContain("private answer");
  });

  it.each(["default", "throw", "forged", "failed"])("keeps engine-owned status (%s)", async scenario => {
    const mode = scenario === "default" || scenario === "throw" ? "answer" : "fail";
    const format = (result: ForegroundResult): string => {
      if (scenario === "throw") throw new Error("private formatter details");
      if (scenario === "forged") return { status: "ok", isError: false, writeReceipt: {} } as unknown as string;
      return "formatted " + result.status;
    };
    const tool = delegate(scenario === "default" ? undefined : format);
    const engine = createAgentEngine({ modelPort: model(mode) });
    const run = await engine.open("p", { target, input: "start", tools: [tool] }, "i");
    const [settlement] = (await run.waitForTerminal()).settlements;
    expect(settlement).toMatchObject({ status: mode === "fail" ? "error" : "ok", isError: mode === "fail" });
    expect(settlement).not.toHaveProperty("writeReceipt");
    if (scenario === "default") expect(settlement?.content).toEqual([{ type: "text", text: "private answer" }]);
    else if (scenario === "failed") expect(settlement?.content).toEqual([{ type: "text", text: "formatted failed" }]);
    else {
      expect(JSON.stringify(settlement?.content)).toContain("unavailable");
      expect(JSON.stringify(settlement?.content)).not.toContain("private");
    }
  });

  it.each(["same", "version", "removed"])("projects a compacted child without re-executing its parent (%s)", async binding => {
    const rootDir = await createTempDir("project-child");
    const journal = new FileTransactionalJournal({ rootDir });
    const policyGate = new DefaultPolicyGate({ allowedTools: ["delegate", "read"], approvalRequiredTools: ["read"] });
    const execute = vi.fn(async () => ({ kind: "delegate" as const, input: "review", allowedTools: ["read"] }));
    const tool = { ...delegate(() => "old"), execute, effectClass: "external" as const };
    const leaf = { ...base, name: "read", effectClass: "external" as const, execute: async () => "seen" };
    const tools = [tool, leaf];
    const config = { modelPort: model("leaf"), defaultTools: tools, defaultGovernance: { policyGate }, autoResumeParked: false };
    const engine = createAgentEngine({ ...config, journal });
    await engine.open("p", { target, input: "start", tools, limits: { maxConcurrentTools: 1 } }, "i");
    await vi.waitFor(async () => {
      expect((await journal.snapshot("p"))?.parked).toBe(true);
      expect(engine.getActiveDriverCount!()).toBe(0);
    }, { timeout: 10_000, interval: 40 });
    const id = (await journal.getParkedState("p"))!.pendingExternalJobs[0]!.foregroundChildId!;
    const ticket = (await journal.getParkedState(id))!.pendingApprovals[0]!.ticket;
    await journal.compactRun("p");
    const peer = createAgentEngine({ ...config, journal: new FileTransactionalJournal({ rootDir }) });
    await peer.submit(id, "approve", { type: "approval_decision", requestId: ticket.requestId, approved: true });
    const child = await (await peer.resume(id)).waitForTerminal();
    expect(child.status).toBe("completed");
    await journal.compactRun(id);
    const project = vi.fn((result: ForegroundResult) => "verified " + result.toolUses);
    const rebound = { ...tool, version: binding === "version" ? "2" : "1",
      projectForegroundResult: binding === "removed" ? undefined : project };
    const terminal = await (await peer.resume("p", { tools: [rebound, leaf] })).waitForTerminal();
    expect(terminal.settlements).toMatchObject([{ status: "ok", isError: false }]);
    expect(execute).toHaveBeenCalledTimes(1);
    if (binding === "same") {
      const facts = (await journal.snapshot(id))!.facts;
      const start = facts.find(f => f.type === "run_opened")!.openedAtMs!;
      const end = facts.find(f => f.type === "run_terminal")!.sealedAtMs!;
      expect(project).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ args: { topic: "cost" },
        runId: id, usage: child.usage, durationMs: end - start, toolUses: 1 }));
      expect(terminal.settlements[0]?.content).toEqual([{ type: "text", text: "verified 1" }]);
    } else {
      expect(project).not.toHaveBeenCalled();
      expect(JSON.stringify(terminal.settlements)).toContain("unavailable");
      expect(JSON.stringify(terminal.settlements)).not.toContain("private");
    }
  }, 25_000);
});
