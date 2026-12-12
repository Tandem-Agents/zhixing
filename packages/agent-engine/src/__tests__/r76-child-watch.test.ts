import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const dist = pathToFileURL(resolve(import.meta.dirname, "../../dist/index.js")).href;
const probe = `
  import assert from "node:assert/strict";
  import { createAgentEngine, MemoryJournal } from ${JSON.stringify(dist)};
  const [storage, mode] = process.argv.slice(1);
  const journal = new MemoryJournal();
  const narrow = { isDurable: false };
  for (const name of ["openRun", "append", "read", "snapshot", "admitStart", "commitMultiRun"])
    narrow[name] = journal[name].bind(journal);
  const ready = Promise.withResolvers(), stop = Promise.withResolvers();
  const engine = createAgentEngine({
    journal: storage === "direct" ? journal : narrow,
    modelPort: { canContinue: () => false, async *stream({ runId }) {
      if (runId === "parent") await new Promise(() => {});
      ready.resolve();
      await stop.promise;
      yield { type: "text_delta", text: "done" };
      yield { type: "turn_end", stopReason: "end_turn" };
    } },
  });
  const target = { provider: "mock", model: "m", endpoint: "local", authDomain: "test", protocol: "openai-responses" };
  await engine.open("parent", { target, input: "main" }, "p");
  const child = await engine.spawnSubRun("parent", { runId: "child", input: "work" }, "c");
  await ready.promise;
  const result = mode === "wait" ? child.waitForTerminal() : undefined;
  if (mode !== "register") {
    const reader = engine.observe(child, 1e6)[Symbol.asyncIterator]();
    const pending = reader.next();
    await reader.return();
    assert.equal((await pending).done, true);
  }
  // Nothing else keeps this process alive. A real waiter must see the result.
  // Registration or a cancelled subscription must let Node exit before the timer.
  setTimeout(() => { console.log("completed"); stop.resolve(); }, 400).unref();
  if (result) assert.equal((await result).status, "completed");
  console.log("done");
`;

it.each(["direct", "forwarded"])("only a waiting reader keeps a shared child alive (%s)", async storage => {
  for (const mode of ["register", "unsubscribe", "wait"]) {
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", probe, storage, mode],
      { windowsHide: true, timeout: 5000 });
    expect(stdout.trim().split(/\r?\n/)).toEqual(mode === "wait" ? ["completed", "done"] : ["done"]);
  }
}, 16_000);
