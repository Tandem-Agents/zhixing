import { createTempDir } from "@zhixing-ai/test-utils";
import { expect, it, vi } from "vitest";
import {
  createAgentEngine, DefaultPolicyGate, FileTransactionalJournal, MemoryJournal,
  type EngineToolSpec, type ModelPort, type ModelStreamFrame,
} from "../durable.js";
import { createCodeModeOrchestrationStrategy } from "../strategies.js";

const target = { provider: "test", endpoint: "local", model: "test", authDomain: "test", protocol: "openai-responses" };
const usage = { totalInputTokens: 3, uncachedInputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0,
  outputTokens: 2, authoritative: true };

function* call(name: string, sourceIndex: number, args = {}): Iterable<ModelStreamFrame> {
  const id = { sourceIndex, providerCallId: "k" + sourceIndex };
  yield { type: "tool_call_start", name, ...id };
  yield { type: "tool_call_delta", argsFragment: JSON.stringify(args), ...id };
  yield { type: "tool_call_end", ...id };
}

// The delegation covers A, B and C. Its child writes only A. All later calls
// wait for the delegation, so none can be mistaken for work already in flight.
for (const batch of [false, true]) {
  it.each(["completed", "uncertain", "multiple", "parked"])(
    `orders successors by the child's actual effect (batch=${batch}, %s)`, async mode => {
      const rootDir = mode === "parked" ? await createTempDir("delegate-order") : undefined;
      const journal = rootDir ? new FileTransactionalJournal({ rootDir }) : new MemoryJournal();
      const started: string[] = [];
      const base = { version: "1", schema: { type: "object" }, conflictDomain: "report", effectClass: "external" } as const;
      const writes = mode === "multiple" ? ["save", "saveD"] : ["save"];
      let together!: () => void;
      const ready = new Promise<void>(resolve => { together = resolve; });
      const tools: EngineToolSpec[] = [
        { ...base, name: "delegate", executionMode: "foreground", resolveResources: () => ["report:A", "report:B", "report:C", "report:D"],
          async execute() { return { kind: "delegate", input: "save", allowedTools: writes }; } },
        ...writes.map<EngineToolSpec>(name => ({
          ...base, name, resolveResources: () => [name === "save" ? "report:A" : "report:D"],
          async execute() {
            started.push(name);
            if (started.length === writes.length) together();
            await ready;
            if (mode === "completed") return "ok";
            throw Object.assign(new Error("unknown write outcome"), { writerStopped: true, noExternalJob: true });
          },
        })),
        ...["writeC", "readA", "readB", "readD"].map<EngineToolSpec>(name => ({
          ...base, name, effectClass: name === "writeC" ? "external" : "pure_read",
          resolveResources: () => ["report:" + name.at(-1)],
          async execute() { started.push(name); return "ok"; },
        })),
      ];
      const policyGate = new DefaultPolicyGate({
        allowedTools: [...tools.map(t => t.name), "run_tool_batch"],
        approvalRequiredTools: rootDir ? ["save"] : [],
      });
      const seen = new Set<string>();
      const modelPort: ModelPort = { canContinue: () => false, async *stream({ runId }) {
        if (seen.has(runId)) {
          yield { type: "text_delta", text: "done" };
          yield { type: "turn_end", stopReason: "end_turn", usage };
          return;
        }
        seen.add(runId);
        const names = ["delegate", "writeC", "readA", "readB", "readD"];
        if (runId !== "root") for (const [i, name] of writes.entries()) yield* call(name, i);
        else if (batch) yield* call("run_tool_batch", 0, { calls: names.map(name => ({ name, args: {} })) });
        else for (const [index, name] of names.entries()) yield* call(name, index);
        yield { type: "turn_end", stopReason: "tool_use", usage };
      } };
      const options = { modelPort, defaultTools: tools, defaultGovernance: { policyGate }, autoResumeParked: false };
      let engine = createAgentEngine({ ...options, journal });
      const initial = await engine.open("root", {
        target, input: "delegate", tools, governance: { policyGate },
        ...(batch && { toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate }) }),
      }, "i");
      let handle = initial;
      if (journal instanceof FileTransactionalJournal && rootDir) {
        await vi.waitFor(async () => expect((await initial.getSnapshot())?.parked).toBe(true), { timeout: 6_000 });
        expect(started).toEqual([]);
        const child = (await journal.getParkedState("root"))!.pendingExternalJobs[0]!.foregroundChildId!;
        const ticket = (await journal.getParkedState(child))!.pendingApprovals[0]!.ticket;
        await journal.compactRun("root");
        engine = createAgentEngine({ ...options, journal: new FileTransactionalJournal({ rootDir }) });
        await engine.submit(child, "ok", { type: "approval_decision", requestId: ticket.requestId, approved: true });
        expect((await (await engine.resume(child)).waitForTerminal()).status).toBe("uncertain");
        handle = await engine.resume("root");
      }
      const result = await handle.waitForTerminal();
      const closed = await handle.getSnapshot();
      const leaf = closed!.facts.flatMap(f => f.type === "tool_settled" && !f.settlement.isMetaWrapper ? [f.settlement] : []);
      expect(leaf).toHaveLength(5);
      expect(new Set(leaf.map(s => s.callKey)).size).toBe(5);
      if (mode === "completed") {
        expect(result.status).toBe("completed");
        expect(started[0]).toBe("save");
        expect(started.slice(1).sort()).toEqual(["readA", "readB", "readD", "writeC"]);
      } else {
        expect(started.slice(0, writes.length).sort()).toEqual(writes);
        expect(started.slice(writes.length).sort()).toEqual(mode === "multiple" ? ["readB"] : ["readB", "readD"]);
        expect(result.status).toBe("uncertain");
        expect(result.unconfirmedEffects.map(e => e.toolName).sort()).toEqual(writes);
        for (const e of result.unconfirmedEffects) expect(e.targetResources).toEqual([e.toolName === "save" ? "report:A" : "report:D"]);
        for (const name of mode === "multiple" ? ["writeC", "readA", "readD"] : ["writeC", "readA"]) {
          expect(leaf.find(s => s.toolName === name)).toMatchObject({ status: "cancelled", notStartedReason: "predecessor_uncertain" });
          expect(closed!.facts.some(f => f.type === "tool_dispatched" && f.toolName === name)).toBe(false);
        }
        expect(leaf.find(s => s.toolName === "readB")?.status).toBe("ok");
      }
      expect(closed?.terminal).toEqual(result);
    }, 15_000,
  );
}
