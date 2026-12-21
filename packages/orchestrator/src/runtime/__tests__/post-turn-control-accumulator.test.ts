import { expect, it } from "vitest";
import type { AgentEventMap, PostTurnControlIntent } from "@zhixing-ai/core/types";
import { EventBus } from "@zhixing-ai/core/events";
import { subscribePostTurnControlAccumulator } from "../post-turn-control-accumulator.js";
import { runContextStorage } from "../run-context.js";

function setup() {
  const bus = new EventBus<AgentEventMap>();
  const send = (toolCallKey: string, intent: PostTurnControlIntent) =>
    runContextStorage.run({ bus, lineage: "main", toolCallKey }, () =>
      bus.emit("post_turn_control:requested", intent));
  return { bus, send, ...subscribePostTurnControlAccumulator(bus) };
}

it("keeps explicit stops independently of navigation, with one delivery per successful call", async () => {
  const { bus, send, take } = setup();
  const stop = { kind: "stop_task", conversationId: "main", runId: "old-task" } as const;
  await bus.emit("post_turn_control:requested", { kind: "exit" });
  expect(take("a")).toBeUndefined();
  await send("a", stop);
  await send("b", { kind: "exit" });
  await send("a", { kind: "enter", sceneId: "new" });
  await send("a", stop);
  expect(take("a")).toEqual({ intent: { kind: "enter", sceneId: "new" }, stops: [{ conversationId: "main", runId: "old-task" }] });
  expect(take("a")).toBeUndefined();
  expect(take("b")).toEqual({ intent: { kind: "exit" } });
});

it("keeps the last navigation and records conflicts between different intent kinds", async () => {
  const { send, take } = setup();
  await send("a", { kind: "exit" });
  await send("a", { kind: "enter", sceneId: "first" });
  await send("a", { kind: "enter", sceneId: "second" });
  expect(take("a")).toEqual({ intent: { kind: "enter", sceneId: "second" }, conflict: { kindsSeen: ["exit", "enter"] } });
  await send("b", { kind: "set_workdir", sceneId: "scene-x", workspace: { deviceId: "d", bindingRef: "w" } });
  await send("b", { kind: "set_workdir", sceneId: "scene-x", workspace: null });
  expect(take("b")).toEqual({ intent: { kind: "set_workdir", sceneId: "scene-x", workspace: null } });
});

it("preserves event order and independent, idempotent unsubscription", async () => {
  const { bus, send, take, dispose } = setup();
  const seen: string[] = [];
  bus.on("post_turn_control:requested", intent => { seen.push(intent.kind); });
  const second = subscribePostTurnControlAccumulator(bus);
  await send("same", { kind: "enter", sceneId: "shared" });
  dispose();
  dispose();
  await send("same", { kind: "exit" });
  expect(seen).toEqual(["enter", "exit"]);
  expect(take("same")).toEqual({ intent: { kind: "enter", sceneId: "shared" } });
  expect(second.take("same")).toEqual({ intent: { kind: "exit" }, conflict: { kindsSeen: ["enter", "exit"] } });
});
