import { describe, expect, it, vi } from "vitest";
import { createTempDir } from "@zhixing-ai/test-utils";
import { DefaultPolicyGate, DurableRecoveryOrchestrator, FileTransactionalJournal, ResourceLockCoordinator, WriterLivenessTracker, type DurableTurnHeader } from "../durable.js";
import { decideTurn, pairedTurnEntries } from "../turn.js";
import {
  createAgentEngine, emptyNormalizedUsage,
  type EngineToolSpec, type ModelPort, type ToolCallItem, type ToolSettlementItem,
} from "../index.js";
import { decideCall, priorToolActivity } from "../attempt-actions.js";

const call: ToolCallItem = {
  type: "tool_call", name: "update", providerCallId: "tool", callKey: "stable",
  sourceIndex: 1, args: {}, argsDigest: "digest", effectIdempotencyKey: "write-once",
};
const result: ToolSettlementItem = {
  kind: "tool_settlement", toolName: call.name, callKey: call.callKey, providerCallId: call.providerCallId,
  seq: 1, status: "denied", content: [], isError: true,
};

describe("decisions at the common tool boundary", () => {
  it("distinguishes a refused call from missing proof and a real start", () => {
    expect(priorToolActivity([])).toBe("none");
    expect(priorToolActivity([{ ...result, notStartedReason: "invalid_arguments" }])).toBe("none");
    expect(priorToolActivity([result])).toBe("unknown");
    expect(priorToolActivity([result, { ...result, executionStarted: true }])).toBe("started");
  });

  it("admits independent reads early and keeps incomplete, conflicting or explicitly deferred calls waiting", () => {
    const prefix = { call, effectClass: "stateful_local", complete: true, predecessor: false } as const;
    const evidence = [
      { ...prefix, complete: false }, { ...prefix, predecessor: true }, prefix,
      { ...prefix, prior: result },
      { ...prefix, effectClass: "pure_read", complete: false },
      { ...prefix, call: { ...call, release: "after_turn" }, effectClass: "pure_read", complete: false },
    ] as const;
    const expected = [
      { action: "wait" }, { action: "wait" },
      { action: "admit", callKey: call.callKey }, { action: "settled", result },
      { action: "admit", callKey: call.callKey }, { action: "wait" },
    ];
    expect(evidence.map(decideCall)).toEqual(expected);
  });

  it("reconstructs the same actions and ordered facts from the live turn, park and cold checkpoint", async () => {
    const rootDir = await createTempDir("turn-decisions");
    const runId = "approval-sequence";
    const journal = new FileTransactionalJournal({ rootDir });
    const execute = vi.fn(async () => ({ kind: "completed" as const, isError: false, content: "written" }));
    const tool: EngineToolSpec = {
      name: "update", schema: { type: "object", properties: {} }, execute,
      effectClass: "stateful_local", conflictDomain: "minutes",
      resolveResources: () => ["file:minutes"], inspectResourceVersion: () => "v1", supportsCasPrecondition: true,
    };
    const governance = { policyGate: new DefaultPolicyGate({ allowedTools: ["update"], approvalRequiredTools: ["update"] }) };
    let contacted = 0;
    const modelPort: ModelPort = {
      canContinue: () => false,
      async *stream() {
        yield { type: "turn_start" };
        if (++contacted === 1) {
          const id = { sourceIndex: 0, providerCallId: "tool" };
          yield { type: "tool_call_start", name: tool.name, ...id };
          yield { type: "tool_call_delta", argsFragment: "{}", ...id };
          yield { type: "tool_call_end", ...id };
          yield { type: "turn_end", stopReason: "tool_use", usage: emptyNormalizedUsage() };
        } else {
          yield { type: "text_delta", text: "done" };
          yield { type: "turn_end", stopReason: "end_turn", usage: emptyNormalizedUsage() };
        }
      },
    };
    const engine = createAgentEngine({ modelPort, journal, autoResumeParked: false });
    const handle = await engine.open(runId, {
      target: { provider: "fixture", endpoint: "local", model: "test", protocol: "openai-responses", authDomain: "fixture" },
      tools: [tool], governance, input: "authorize",
    }, "request");
    for await (const { event } of engine.observe(handle)) {
      if (event.type === "run_parked" || event.type === "run_terminal") break;
    }
    const parked = await handle.getSnapshot();
    expect(parked?.parked).toBe(true);
    expect(execute).not.toHaveBeenCalled();
    const rows = (await journal.read(runId)).map(row => row.entry);
    const live = rows.findLast(row => row.kind === "in_flight_turn" && row.state);
    const checkpoint = rows.findLast(row => row.kind === "parked_state" && row.state);
    if (live?.kind !== "in_flight_turn" || !live.state || checkpoint?.kind !== "parked_state" || !checkpoint.state) throw new Error("Missing turn history");
    await journal.compactRun(runId);
    const reopened = new FileTransactionalJournal({ rootDir });
    const reread = vi.spyOn(reopened, "read");
    const reconstructed = await new DurableRecoveryOrchestrator(reopened, new ResourceLockCoordinator(), new WriterLivenessTracker()).reconstructRunState(runId);
    if (!reconstructed?.parkedState) throw new Error("Missing cold checkpoint");
    expect(reread).not.toHaveBeenCalled();
    const approval = checkpoint.state.pendingApprovals[0]!;
    const evidence: ToolSettlementItem = {
      kind: "tool_settlement", seq: 0, callKey: approval.callKey, providerCallId: approval.providerCallId,
      toolName: approval.toolName, status: "ok", executionStarted: true, isError: false, content: [{ type: "text", text: "written" }],
    };
    const inspect = (turn: DurableTurnHeader) => {
      const invocation = turn.assistantBlocks.find(block => block.type === "tool_call")!;
      const outcome = { settlements: [] as ToolSettlementItem[], unconfirmedEffects: [], terminateAfterCallTriggered: false, terminateCallFailed: false };
      return {
        held: decideTurn({ turn, outcome: { ...outcome, parkedApprovals: [approval] } }, true, false),
        admitted: decideCall({ call: invocation, effectClass: approval.effectClass, complete: true, predecessor: false }),
        next: decideTurn({ turn, outcome: { ...outcome, settlements: [evidence] } }, true, false),
        entries: pairedTurnEntries(turn, [evidence], reconstructed.nextSeq + 1),
      };
    };
    const plans = [live.state, checkpoint.state, reconstructed.parkedState].map(inspect);
    for (const plan of plans) {
      expect(plan).toEqual(plans[0]);
      expect(plan.held.action).toBe("park");
      expect(plan.admitted).toEqual({ action: "admit", callKey: approval.callKey });
      expect(plan.next).toEqual({ action: "pair" });
      expect(plan.entries).toMatchObject([
        { kind: "canonical", item: { kind: "assistant_turn", attemptId: checkpoint.state.attemptId } },
        { kind: "canonical", item: { kind: "tool_settlement", callKey: approval.callKey, status: "ok" } },
      ]);
    }
    const coldEngine = createAgentEngine({ modelPort, journal: reopened, defaultTools: [tool], defaultGovernance: governance });
    await coldEngine.submit(runId, "allow", { type: "approval_decision", requestId: approval.ticket.requestId, approved: true });
    const terminal = await (await coldEngine.resume(runId)).waitForTerminal();
    expect(terminal.status).toBe("completed");
    expect(terminal.settlements).toHaveLength(1);
    expect(terminal.settlements[0]).toMatchObject({ callKey: approval.callKey, status: "ok", executionStarted: true });
    expect(execute).toHaveBeenCalledOnce();
    expect(contacted).toBe(2);
    const snap = await reopened.snapshot(runId);
    expect(snap?.facts.filter(f => f.type === "tool_settled")).toMatchObject([
      { settlement: { callKey: approval.callKey, executionStarted: true } },
    ]);
  });

  it.each(["pure_read", "stateful_local"] as const)("uses the public memory kernel with %s", async effectClass => {
    const execute = vi.fn(async () => ({ kind: "completed" as const, isError: false, content: "minutes" }));
    const tool: EngineToolSpec = {
      name: "minutes", effectClass, schema: { type: "object", properties: {} }, execute,
      ...(effectClass === "stateful_local" ? { durabilityRequirement: "durable_journal_required" } : {}),
    };
    let calls = 0;
    const modelPort: ModelPort = {
      canContinue: () => false,
      async *stream() {
        yield { type: "turn_start" };
        if (++calls === 1) {
          const id = { sourceIndex: 0, providerCallId: "minutes" };
          yield { type: "tool_call_start", name: "minutes", ...id };
          yield { type: "tool_call_delta", argsFragment: "{}", ...id };
          yield { type: "tool_call_end", ...id };
          yield { type: "turn_end", stopReason: "tool_use", usage: emptyNormalizedUsage() };
        } else {
          yield { type: "text_delta", text: "accepted" };
          yield { type: "turn_end", stopReason: "end_turn", usage: emptyNormalizedUsage() };
        }
      },
    };
    const engine = createAgentEngine({ modelPort });
    const terminal = await engine.run({
      input: "read minutes", target: { provider: "test", endpoint: "local", authDomain: "test", protocol: "openai-responses", model: "test" },
      tools: [tool],
    });
    if (effectClass === "pure_read") {
      expect(execute).toHaveBeenCalledOnce();
      expect(terminal.status).toBe("completed");
      expect(terminal.finalOutputText).toBe("accepted");
    } else {
      expect(execute).not.toHaveBeenCalled();
      expect(terminal.durabilityRequired?.callKey).toBeTruthy();
    }
  });
});
