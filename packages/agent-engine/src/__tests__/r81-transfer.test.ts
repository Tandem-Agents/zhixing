import { createTempDir } from "@zhixing-ai/test-utils";
import { expect, it } from "vitest";
import { createAgentEngine, FileTransactionalJournal, InMemoryBudgetLease, type EngineToolSpec, type ModelPort } from "../durable.js";

const target = { provider: "fixture", endpoint: "local", model: "m", authDomain: "fixture", protocol: "openai-responses" };
const usage = { totalInputTokens: 3, uncachedInputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0,
  outputTokens: 2, authoritative: true };
const pricing = { inputPerMillionMicros: 1e6, outputPerMillionMicros: 1e6, cacheReadPerMillionMicros: 1e6, cacheWritePerMillionMicros: 1e6 };

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
}

it.each(["local", "observed", "cold"])("transfers only the hard slice and enforces the committed amount (%s)", async path => {
  const rootDir = await createTempDir("soft-root");
  const pReady = gate(), cReady = gate(), resume = gate(), finish = gate();
  const sent: string[] = [];
  const tool: EngineToolSpec = { name: "read", version: "1", effectClass: "pure_read",
    schema: { type: "object" }, async execute() { return "done"; } };
  const open = (original: boolean) => {
    const modelPort: ModelPort = {
      canContinue: () => false,
      async countInputTokensUpperBound({ runId }) {
        if (original && runId === "p") { pReady.open(); await finish.wait; }
        if (original && runId === "c") { cReady.open(); await resume.wait; }
        return 3;
      },
      async *stream({ runId }) {
        sent.push(runId);
        if (runId === "c") {
          const call = { sourceIndex: 0, providerCallId: "k" + sent.length };
          yield { type: "tool_call_start", ...call, name: "read" };
          yield { type: "tool_call_delta", ...call, argsFragment: "{}" };
          yield { type: "tool_call_end", ...call };
          yield { type: "turn_end", stopReason: "tool_use", usage };
        } else {
          yield { type: "text_delta", text: "done" };
          yield { type: "turn_end", stopReason: "end_turn", usage };
        }
      },
    };
    return createAgentEngine({ journal: new FileTransactionalJournal({ rootDir }), modelPort, defaultTools: [tool] });
  };
  const first = open(true), peer = open(false);
  const budgetLease = new InMemoryBudgetLease({ leaseId: "root", hardBudget: false, maxTotalTokens: 1, maxCostMicros: 1 });
  const parent = await first.open("p", { target, input: "p", pricing, tools: [tool], maxOutputTokens: 2,
    limits: { maxSteps: 4 }, governance: { budgetLease } }, "pi");
  try {
    await pReady.wait;
    const child = await first.spawnSubRun!("p", {
      runId: "c", input: "child", budgetSlice: { maxTotalTokens: 10, maxCostMicros: 10 },
    }, "ci");
    await cReady.wait;
    const req = { parentRunId: "p", childRunId: "c", transferId: "move", controllerId: "new" };
    const receipt = await (path === "local" ? first : peer).detachSubRun!(req);
    expect(receipt).toMatchObject({ detached: true, transferredTokens: 10, transferredCostMicros: 10 });
    expect(await peer.detachSubRun!(req)).toEqual(receipt);
    const actual = path === "cold" ? await peer.resume("c", { tools: [tool] }) : child;
    if (path !== "cold") resume.open();
    const result = await actual.waitForTerminal();
    expect(result.status).toBe("limit_exceeded");
    expect(result.error?.code).toBe("budget_exceeded");
    expect(sent).toEqual(["c", "c"]);
    resume.open();
    expect(await child.waitForTerminal()).toEqual(result);
    finish.open();
    expect((await parent.waitForTerminal()).status).toBe("completed");
    expect(sent).toEqual(["c", "c", "p"]);
    expect(budgetLease.snapshot().hardBudget).toBe(false);
  } finally { resume.open(); finish.open(); }
}, 18_000);
