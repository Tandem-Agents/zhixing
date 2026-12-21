import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createTempDir } from "@zhixing-ai/test-utils";
import { createAgentEngine, FileTransactionalJournal, type ModelPort } from "@zhixing-ai/agent-engine/durable";
import { createBuiltinToolPort, createWriteTool } from "@zhixing-ai/tools-builtin";
import { gate } from "./engine-probe.js";
import { bindHostExecution } from "../engine-adapters.js";

it.each([false, true])("cancels via the original host's durable file receipt after a lost acknowledgement, receipt=%s", async receipt => {
  const home = await createTempDir("file-cancel");
  const rootDir = join(home, "runtime", "engine", "runs");
  const workingDirectory = join(home, "work");
  await mkdir(workingDirectory);
  const journal = new FileTransactionalJournal({ rootDir });
  const tools = createBuiltinToolPort([createWriteTool()], { workingDirectory,
    durableReceiptDir: join(rootDir, receipt ? "receipts" : "isolated"),
    fenceVerifier: journal.createFenceVerifier() });
  let requests = 0;
  const modelPort: ModelPort = { canContinue: () => false, async *stream() {
    requests++;
    const id = { providerCallId: "write", sourceIndex: 0 };
    yield { type: "tool_call_start", ...id, name: "write" };
    yield { type: "tool_call_delta", ...id, argsFragment: JSON.stringify({
      path: "result.txt", content: "written", expectedResourceVersion: "absent",
    }) };
    yield { type: "tool_call_end", ...id };
    yield { type: "turn_end", stopReason: "tool_use" };
  } };
  const reached = gate<string>(), release = gate<void>();
  const append = journal.append.bind(journal);
  journal.append = async (...args) => {
    const item = args[3].find(e => e.kind === "writer_state_update" && e.settledSnapshot?.writeReceipt?.committed);
    if (item?.kind === "writer_state_update") {
      reached.resolve(item.callKey);
      await release.promise;
    }
    return append(...args);
  };
  const engine = createAgentEngine({ modelPort, journal, autoResumeParked: false });
  const handle = await engine.open("r", { target: { provider: "fixture", endpoint: "local",
    authDomain: "test", protocol: "openai-responses", model: "m" }, input: "write", tools }, "i");
  const prior = handle.waitForTerminal().catch(() => undefined);
  try {
    const key = await Promise.race([reached.promise, prior.then(() => { throw Error("write did not reach the receipt"); })]);
    expect(await readFile(join(workingDirectory, "result.txt"), "utf8")).toBe("written");
    const fresh = new FileTransactionalJournal({ rootDir });
    await fresh.compactRun("r");
    const host = bindHostExecution(home).authority!;
    const binding = { v: 1 as const, providerIds: [], authorityId: host.id, inputDigest: "i", runId: "r", deviceDigest: "test" };
    expect(await host.cancelAndCheck!({ ...binding, inputDigest: "wrong" })).toBe(false);
    expect((await fresh.snapshot("r"))?.cancelAccepted).toBeFalsy();
    expect(await host.cancelAndCheck!(binding)).toBe(receipt);
    const result = (await fresh.snapshot("r"))!.terminal!;
    expect(result.status).toBe(receipt ? "cancelled" : "uncertain");
    expect(result.settlements[0]!.callKey).toBe(key);
    expect(!!result.settlements[0]!.writeReceipt?.committed).toBe(receipt);
    expect(await fresh.listUnverifiedWritersInDomain("workspace")).toHaveLength(receipt ? 0 : 1);
    expect(requests).toBe(1);
  } finally { release.resolve(); await prior; }
}, 20000);
