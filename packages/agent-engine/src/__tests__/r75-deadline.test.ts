import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { it } from "vitest";

// No test runner handles in the child. An unreferenced deadline leaves top-level await unsettled.
const dist = pathToFileURL(resolve(import.meta.dirname, "../../dist/index.js")).href;
const script = `
  import assert from "node:assert/strict";
  import { createAgentEngine, runAgent } from ${JSON.stringify(dist)};
  const [mode, stage] = process.argv.slice(1);
  const stalled = new Promise(() => {});
  const childStarted = Promise.withResolvers();
  let streams = 0, reservations = 0;
  const modelPort = { canContinue: () => false, async *stream({ runId }) {
    streams++;
    if (runId === "child") childStarted.resolve();
    await stalled;
  } };
  const budgetLease = {
    reserve() { reservations++; return stalled; }, settle() {}, releaseUndelivered() {},
    snapshot: () => ({ maxTotalTokens: 10000, hardBudget: true, consumedTokens: 0,
      reservedPendingTokens: 0, consumedCostMicros: 0, reservedPendingCostMicros: 0 }),
  };
  const spec = {
    target: { provider: "mock", model: "m", authDomain: "test", protocol: "openai-responses", endpoint: "local" },
    input: "go", limits: { deadlineMs: mode === "idle" ? 60000 : 150 },
    ...(stage === "budget" ? { governance: { budgetLease } } : {}),
  };
  const engine = createAgentEngine({ modelPort });
  async function run() {
    if (mode === "single") return runAgent(modelPort, spec);
    const handle = await engine.open("r", spec, "i");
    if (mode === "handle") return handle.waitForTerminal();
    if (mode === "idle") {
      await engine.spawnSubRun("r", { runId: "child", input: "go" }, "c");
      await childStarted.promise;
    }
    const terminal = mode === "observe" && (async () => {
      for await (const { event } of engine.observe(handle)) {
        if (event.type === "run_terminal") return event.terminal;
      }
    })();
    const other = engine.observe(handle, Number.MAX_SAFE_INTEGER)[Symbol.asyncIterator]();
    const pending = other.next();
    await other.return();
    assert.equal((await pending).done, true);
    return terminal;
  }
  const result = await run();
  if (mode !== "idle") {
    assert.equal(result.status, "limit_exceeded");
    assert.deepEqual([reservations, streams], stage === "budget" ? [1, 0] : [0, 1]);
  }
`;

it.each(["single budget", "single stream", "handle budget", "handle stream", "observe stream", "idle stream"])(
  "private run deadline in a standalone process (%s)", async mode => {
    await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, ...mode.split(" ")],
      { windowsHide: true, timeout: 5000 });
  }, 8000,
);
