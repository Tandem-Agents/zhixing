import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { createTempDir } from "@zhixing-ai/test-utils";
import { describe, expect, it } from "vitest";
import {
  createAgentEngine, FileTransactionalJournal, ResourceLockCoordinator, type EngineToolSpec, type RunTerminal,
} from "../durable.js";

const target = { provider: "fixture", endpoint: "local", authDomain: "test", protocol: "openai-responses", model: "m" };
const base = { version: "1", schema: { type: "object" }, effectClass: "external", conflictDomain: "report" } as const;

describe("a nested wait crosses a file authority and a host queue", () => {
  it.each(["cycle", "chain"])("checks current holders before rejecting an edge (%s)", async scenario => {
    const rootDir = await createTempDir("wait-chain");
    const local = new ResourceLockCoordinator();
    const sides: string[] = [];
    const traces: string[] = [];
    let release!: () => void;
    const ready = new Promise<void>(r => { release = r; });

    async function run(id: string, wanted: string): Promise<RunTerminal> {
      let turns = 0;
      const tools: EngineToolSpec[] = [
        { ...base, name: "parent", resolveResources: () => ["report:" + id],
          async execute(_, context) {
            sides.push(id);
            if (sides.length === 4) release();
            await ready;
            const result = await context.invokeNestedTool!("child", {});
            traces.push(result.notStartedReason ?? result.status);
            return "done";
          } },
        { ...base, name: "child", resolveResources: () => ["report:" + wanted], execute: async () => "leaf" },
      ];
      const engine = createAgentEngine({
        journal: id === "A" ? undefined : new FileTransactionalJournal({ rootDir }),
        lockCoordinator: id === "C" ? new ResourceLockCoordinator() : local,
        modelPort: {
          canContinue: () => false,
          async *stream() {
            if (++turns === 1) {
              const ref = { sourceIndex: 0, providerCallId: "parent" };
              yield { type: "tool_call_start", ...ref, name: "parent" };
              yield { type: "tool_call_delta", ...ref, argsFragment: "{}" };
              yield { type: "tool_call_end", ...ref };
              yield { type: "turn_end", stopReason: "tool_use" };
            } else {
              yield { type: "text_delta", text: "done" };
              yield { type: "turn_end", stopReason: "end_turn" };
            }
          },
        },
      });
      return (await engine.open(id, { target, input: "run", tools, limits: { deadlineMs: 13_000 } }, "i")).waitForTerminal();
    }
    const ends = await Promise.all([
      run("A","B"), run("B","C"), run("C","D"), run("D",scenario === "cycle" ? "A" : "independent"),
    ]);
    expect(ends.map(t => t.status)).toEqual(Array(4).fill("completed"));
    expect(traces.sort()).toEqual(scenario === "cycle" ? ["nested_resource_cycle","ok","ok","ok"] : Array(4).fill("ok"));
    expect(await readdir(join(rootDir,"executions"))).toEqual([]);
  }, 20_000);
});
