import { expect, it } from "vitest";
import { createAgentEngine, DefaultPolicyGate, MemoryJournal, type EngineToolSpec, type ModelPort } from "../index.js";
import { createOnDemandToolSearchStrategy } from "../strategies.js";

const target = { provider: "local", endpoint: "fixture", authDomain: "test", model: "test", protocol: "openai-responses", supportsInlineToolBlocks: true };

it.each([false, true])("expands 8 to 800 and rechecks a discovered tool before start (revoke=%s)", async revoked => {
  const started: string[] = [];
  const catalog: EngineToolSpec[] = Array.from({ length: 800 }, (_, index) => ({
    name: "entry" + index, description: index === 799 ? "atlas" : "local",
    effectClass: "pure_read", schema: { type: "object", properties: {} },
    async execute() { started.push("entry" + index); return "done"; },
  }));
  const journal = new MemoryJournal();
  const images: { top: string[]; revealed: string[] }[] = [];
  const modelPort: ModelPort = {
    canContinue: () => false,
    async *stream(request) {
      const names = request.tools.map(tool => tool.name);
      const revealed = (request.inlineToolDeltas ?? []).flatMap(delta => delta.action === "add" ? [delta.tool.name] : []);
      const step = images.push({ top: names, revealed });
      if (step === 1) await engine.updateToolCatalog!("r", catalog, "expanded");
      if (step === 3 && revoked) {
        await engine.submit("r", "withdraw", { type: "revoke_permission", toolName: "entry799" });
      }
      yield { type: "turn_start" };
      if (step > 3) {
        yield { type: "text_delta", text: "finished" };
        yield { type: "turn_end", stopReason: "end_turn" };
        return;
      }
      const name = step === 1 ? "entry0" : step === 2 ? "tool_search" : "entry799";
      const id = { providerCallId: "id-" + step, sourceIndex: 0 };
      yield { type: "tool_call_start", name, ...id };
      yield { type: "tool_call_delta", argsFragment: step === 2 ? '{"query":"atlas"}' : "{}", ...id };
      yield { type: "tool_call_end", ...id };
      yield { type: "turn_end", stopReason: "tool_use" };
    },
  };
  const engine = createAgentEngine({ journal, modelPort });
  const handle = await engine.open("r", {
    target, input: "inspect", tools: catalog.slice(0, 8), catalogRev: "initial",
    governance: { policyGate: new DefaultPolicyGate({ allowedTools: ["tool_search", ...catalog.map(t => t.name)] }) },
    toolVisibilityStrategy: createOnDemandToolSearchStrategy({ directExposureThreshold: 8 }),
  }, "original");
  const result = await handle.waitForTerminal();
  expect(result.status).toBe("completed");
  expect(images).toHaveLength(4);
  expect(images[0]!.top).toEqual(catalog.slice(0, 8).map(t => t.name));
  expect(images[1]!.top).toEqual(["tool_search"]);
  expect(images[2]!.revealed).toContain("entry799");
  expect(result.settlements.map(s => s.status)).toEqual(["ok", "ok", revoked ? "denied" : "ok"]);
  expect(started).toEqual(revoked ? ["entry0"] : ["entry0", "entry799"]);
});
