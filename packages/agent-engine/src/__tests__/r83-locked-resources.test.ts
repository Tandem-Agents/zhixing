import { expect, it } from "vitest";
import { createAgentEngine } from "../index.js";

it("delivers the authorized identity to the final effect", async () => {
  const identity = ["fs:entry:2:3:item", "fs:id:2:5", "fs:path:/real/item"];
  let calls = 0;
  let observed: readonly string[] | undefined;
  const engine = createAgentEngine({
    modelPort: {
      canContinue: () => false,
      async *stream() {
        if (calls++ === 0) {
          const call = { sourceIndex: 0, providerCallId: "w" };
          yield { type: "tool_call_start", name: "write", ...call };
          yield { type: "tool_call_delta", ...call, argsFragment: "{}" };
          yield { type: "tool_call_end", ...call };
          yield { type: "turn_end", stopReason: "tool_use" };
        } else {
          yield { type: "text_delta", text: "done" };
          yield { type: "turn_end", stopReason: "end_turn" };
        }
      },
    },
  });
  const terminal = await engine.run({
    target: { provider: "test", endpoint: "test", model: "test", authDomain: "test", protocol: "openai-responses" },
    input: "write",
    tools: [{
      name: "write", schema: { type: "object" }, effectClass: "stateful_local", conflictDomain: "workspace",
      resolveResources: () => identity,
      execute: async (_args, context) => {
        observed = context.targetResources?.slice();
        return "written";
      },
    }],
  });
  expect(terminal.status).toBe("completed");
  expect(observed).toEqual(identity);
});
