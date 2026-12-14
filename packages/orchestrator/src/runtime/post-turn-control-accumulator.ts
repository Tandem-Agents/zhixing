import type { AgentEventMap, PostTurnControlIntent, PostTurnControlOutcome } from "@zhixing-ai/core/types";
import type { IEventBus } from "@zhixing-ai/core/events";
import { runContextStorage } from "./run-context.js";

/** Stop requests are independent. Navigation takes the last successful intent in source order. */
export function mergePostTurnControl(
  prior: PostTurnControlOutcome | undefined,
  next: PostTurnControlOutcome,
): PostTurnControlOutcome {
  const kinds = new Set<PostTurnControlIntent["kind"]>();
  const stops = new Map<string, { conversationId: string; runId: string }>();
  for (const value of [prior, next]) {
    if (!value) continue;
    const { intent } = value;
    for (const kind of value.conflict?.kindsSeen ?? [intent.kind])
      if (kind !== "stop_task") kinds.add(kind);
    for (const { conversationId, runId } of value.stops ?? (intent.kind === "stop_task" ? [intent] : []))
      stops.set(JSON.stringify([conversationId, runId]), { conversationId, runId });
  }
  return {
    intent: next.intent.kind === "stop_task" && prior ? prior.intent : next.intent,
    ...(stops.size ? { stops: [...stops.values()] } : {}),
    ...(kinds.size > 1 ? { conflict: { kindsSeen: [...kinds] } } : {}),
  };
}

export function subscribePostTurnControlAccumulator(
  eventBus: IEventBus<AgentEventMap>,
  onEvent?: (intent: PostTurnControlIntent) => void,
) {
  const pending = new Map<string | undefined, PostTurnControlOutcome>();
  const unsubscribe = eventBus.on("post_turn_control:requested", (intent) => {
    onEvent?.(intent);
    const key = runContextStorage.getStore()?.toolCallKey;
    pending.set(key, mergePostTurnControl(pending.get(key), { intent }));
  });
  let disposed = false;
  return {
    getOutcome: () => pending.get(undefined),
    take(key: string) {
      const value = pending.get(key);
      pending.delete(key);
      return value;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribe();
    },
  };
}
