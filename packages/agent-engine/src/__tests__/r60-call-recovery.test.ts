import { createTempDir } from "@zhixing-ai/test-utils";
import { describe, expect, it } from "vitest";
import type { EngineToolSpec, JournalPort, ModelPort, ModelStreamFrame, PolicyGate } from "../contracts.js";
import { FileTransactionalJournal } from "../durable-journal.js";
import { createAgentEngine } from "../engine.js";
import { MemoryJournal } from "../memory-journal.js";
import { ResourceLockCoordinator } from "../resource-lock.js";

const target = {
  provider: "test", endpoint: "test", authDomain: "test", model: "model",
  protocol: "openai-responses", maxOutputTokens: 32,
} as const;

function toolTurn(names: string[], beforeEnd?: () => Promise<void>): ModelPort {
  return {
    canContinue: () => true,
    async *stream(): AsyncIterable<ModelStreamFrame> {
      let frameSeq = 1;
      yield { type: "turn_start", frameSeq: frameSeq++ };
      for (const [sourceIndex, name] of names.entries()) {
        const id = { sourceIndex, providerCallId: `call-${sourceIndex}` };
        yield { type: "tool_call_start", frameSeq: frameSeq++, name, ...id };
        yield { type: "tool_call_delta", frameSeq: frameSeq++, argsFragment: "{}", ...id };
        yield { type: "tool_call_end", frameSeq: frameSeq++, ...id };
      }
      if (!names.length) yield { type: "text_delta", frameSeq: frameSeq++, text: "done" };
      await beforeEnd?.();
      yield {
        type: "turn_end", frameSeq, stopReason: names.length ? "tool_use" : "end_turn",
        usage: { uncachedInputTokens: 1, totalInputTokens: 1, cacheReadTokens: 0,
          cacheWriteTokens: 0, outputTokens: 1, authoritative: true },
      };
    },
  };
}

function barrier() {
  let release!: () => void;
  const reached = new Promise<void>(resolve => { release = resolve; });
  return { release, reached };
}

describe("Call identity across a closed turn and a writer change", () => {
  it.each(["success", "returned error", "throw", "shared memory"])("retains the bounded early read (%s) before budget settlement", async mode => {
    const rootDir = mode === "shared memory" ? undefined : await createTempDir("r60-call");
    const base = rootDir ? new FileTransactionalJournal({ rootDir }) : new MemoryJournal();
    const read = barrier(), settled = barrier(), release = barrier();
    const runId = "early-read";
    let reads = 0, writes = 0;
    let value = "before";
    const tools: EngineToolSpec[] = [
      {
        name: "R", schema: { type: "object" }, effectClass: "pure_read", conflictDomain: "read",
        maxOutputBytes: 6,
        async execute() {
          reads++;
          read.release();
          if (mode === "throw") throw new Error(value);
          return { kind: "completed", content: value + " extra", isError: mode === "returned error" };
        },
      },
      {
        name: "W", schema: { type: "object" }, effectClass: "external", conflictDomain: "write",
        async execute() { writes++; return "written"; },
      },
    ];
    const append: JournalPort["append"] = async (...args) => {
      const result = await base.append(...args);
      if (args[0] === runId && args[3].some(e => e.kind === "budget_intent" && e.status === "settled")) {
        settled.release();
        await release.reached;
      }
      return result;
    };
    const journal = new Proxy(base, {
      get(instance, key) {
        if (key === "append") return append;
        const property = Reflect.get(instance, key);
        return typeof property === "function" ? property.bind(instance) : property;
      },
    });
    const first = createAgentEngine({
      journal, autoResumeParked: false,
      modelPort: toolTurn(["R", "W"], async () => {
        await read.reached;
        await new Promise(resolve => setImmediate(resolve));
      }),
    });
    const handle = await first.open(runId, { input: "go", target, tools }, "input");
    try {
      await settled.reached;
      expect([reads, writes]).toEqual([1, 0]);
      const records = await base.read(runId, 0);
      const saved = records.find(record => record.entry.kind === "writer_state_update" &&
        record.entry.settledSnapshot?.toolName === "R");
      const closed = records.find(record => record.entry.kind === "in_flight_turn" && record.entry.state);
      expect(saved?.version).toBeLessThan(closed!.version);
      const expected = {
        toolName: "R", executionStarted: true, status: mode === "throw" || mode === "returned error" ? "error" : "ok",
        content: [{ type: "text", text: "before" }],
      };
      expect(saved?.entry).toMatchObject({ settledSnapshot: expected, writerLiveness: "terminated_verified" });
      value = "after";
      const cold = createAgentEngine({
        journal: rootDir ? new FileTransactionalJournal({ rootDir }) : base, defaultTools: tools,
        autoResumeParked: false, modelPort: toolTurn([]),
      });
      const resumed = await cold.resume(runId, { tools });
      release.release();
      const terminal = await resumed.waitForTerminal();
      expect([reads, writes]).toEqual([1, 1]);
      expect(terminal.settlements.map(s => s.toolName)).toEqual(["R", "W"]);
      expect(terminal.settlements[0]).toMatchObject(expected);
    } finally {
      release.release();
      await handle.waitForTerminal().catch(() => undefined);
    }
  }, 15_000);

  it("rechecks revocation without waiting for an approval notification or acquiring its lock", async () => {
    const rootDir = await createTempDir("r60-call");
    const runId = "revoke-parked";
    const journal = new FileTransactionalJournal({ rootDir });
    const lockCoordinator = new ResourceLockCoordinator();
    let starts = 0;
    const tools: EngineToolSpec[] = [{
      name: "save", effectClass: "external", schema: { type: "object" },
      async execute() { starts++; return "applied"; },
    }];
    const policyGate: PolicyGate = {
      authorize: ctx => ({
        decision: "require_approval", policyRev: "1",
        ticket: { requestId: "approval", argsDigest: ctx.argsDigest, effectClass: ctx.effectClass,
          toolName: ctx.toolName, targetResources: ctx.targetResources, deadlineMs: Date.now() + 60_000 },
      }),
    };
    const first = createAgentEngine({ journal, lockCoordinator, modelPort: toolTurn(["save"]), autoResumeParked: false });
    const handle = await first.open(runId, { target, tools, input: "go", governance: { policyGate } }, "input");
    for await (const { event } of first.observe(handle)) {
      if (event.type === "run_parked" || event.type === "run_terminal") break;
    }
    expect((await journal.snapshot(runId))?.parked).toBe(true);
    expect(starts).toBe(0);
    expect(lockCoordinator.activeHoldCount).toBe(0);
    const cold = createAgentEngine({
      journal: new FileTransactionalJournal({ rootDir }), lockCoordinator, modelPort: toolTurn([]), autoResumeParked: false,
    });
    await cold.submit(runId, "revoke", { type: "revoke_permission", toolName: "save" });
    const resumed = await cold.resume(runId, { tools, governance: { policyGate } });
    const terminal = await resumed.waitForTerminal();
    expect(terminal.settlements).toMatchObject([{ status: "denied", notStartedReason: "permission_revoked" }]);
    expect(terminal.settlements[0]?.executionStarted).toBeUndefined();
    expect(starts).toBe(0);
    expect(lockCoordinator.activeHoldCount).toBe(0);
  }, 10_000);
});
