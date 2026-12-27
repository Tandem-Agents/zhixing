import type {
  CanonicalItem,
  ContextTransformContext, ContextTransformPort, StepItems,
  EngineControlSurface,
  JournalRunSnapshot,
  ModelPort,
} from "@zhixing-ai/agent-engine";
import { projectMessagesForSendView, type Message, type RunInputPort } from "@zhixing-ai/core/types";
import { digest, inputIds, inputParts } from "./engine-transcript.js";

function seen(items: readonly CanonicalItem[], before = Infinity): string[] {
  return items.flatMap((item) =>
    item.kind === "user_input" &&
    item.metadata?.messages &&
    item.seenAtStep !== undefined &&
    item.seenAtStep < before
      ? inputIds(item)
      : [],
  );
}

/** Replaying a sealed result may still owe the owner the last model delivery. */
export async function closeInput(port: RunInputPort | undefined, state: JournalRunSnapshot) {
  if (!port) return;
  const ids = seen(state.items);
  if (ids.length) {
    const last = state.items.findLast((item) => item.kind === "user_input" && item.metadata?.messages);
    if (last?.kind === "user_input" && last.seenAtStep) {
      await port.receive({ boundary: last.seenAtStep, closing: false, seen: ids });
    }
  }
  await port.close();
}

/** Pull the owner's queued input only at the two accepted boundaries: after tools settle
 * and before natural close. Submit commands, never splice the model request by hand. */
export function bindInput(
  input: RunInputPort | undefined,
  runId: string,
  model: ModelPort,
  context: ContextTransformPort | undefined,
  engine: () => EngineControlSurface,
  snapshot: () => Promise<JournalRunSnapshot | undefined>,
  maxTurns: number,
  notify?: (messages: readonly Message[]) => void | Promise<void>,
) {
  if (!input) return { modelPort: model, contextTransform: context, finishInput: undefined };
  let lastAcknowledged: readonly string[] = [];
  const offer = async (boundary: number, closing: boolean, items: readonly CanonicalItem[]) => {
    if (boundary >= maxTurns) return;
    // A staged preview belongs to the next attempt. It is accepted, but cannot be acknowledged yet.
    const delivered = seen(items, boundary + 1);
    const offered = await input.receive({ boundary, closing, seen: delivered });
    lastAcknowledged = delivered;
    if (!offered.length) return;
    const admitted = new Set(seen(items));
    const current = await snapshot();
    for (const { payload, commandId } of Object.values(current?.bufferedNotifications ?? {})) {
      if (payload.notificationKind !== "queued_input" || !commandId) continue;
      const metadata = payload.metadata as Readonly<Record<string, unknown>> | undefined;
      if (metadata?.messages) for (const id of inputIds({ commandId, metadata })) admitted.add(id);
    }
    const messages = offered.filter(message => {
      const id = message.inputIdentity?.id;
      if (!id) return true;
      if (admitted.has(id)) return false;
      admitted.add(id);
      return true;
    });
    if (!messages.length) return;
    const ids = messages.map(
      (message, index) => message.inputIdentity?.id ?? "input:" + boundary + ":" + index,
    );
    // One owner boundary is one atomic delivery. An append cannot interrupt the reply that just ended.
    const id = ids.length === 1 ? ids[0]! : "batch:" + digest(JSON.stringify(ids));
    const receipt = await engine().submit(runId, id, {
      type: closing ? "append_input" : "steer",
      parts: projectMessagesForSendView(messages).flatMap(inputParts),
      metadata: { messages },
    });
    if (receipt.status === "accepted_in_run") await notify?.(messages);
  };
  const pull = async (ctx: StepItems) => {
    if (ctx.runId === runId && ctx.step > 1 && ctx.items.findLast(i => i.kind === "assistant_turn")?.stopReason === "tool_use")
      await offer(ctx.step - 1, false, ctx.items);
  };
  const contextTransform: ContextTransformPort = {
    ...context,
    id: context?.id ?? "session-input",
    ...(context?.beforeModelStep ? {
      async beforeModelStep(ctx: ContextTransformContext) {
        await pull(ctx);
        return context.beforeModelStep?.(ctx);
      },
    } : {
      async beforeProjection(ctx: StepItems) {
        await pull(ctx);
        return context?.beforeProjection?.(ctx);
      },
    }),
    async beforeNaturalClose(ctx) {
      await context?.beforeNaturalClose?.(ctx);
      if (ctx.runId !== runId) return;
      const last = ctx.items.findLast(item => item.kind === "assistant_turn");
      if (last?.stopReason === "end_turn" || last?.stopReason === "stop_sequence")
        await offer(ctx.step, true, ctx.items);
    },
  };
  return {
    modelPort: model,
    contextTransform,
    async finishInput(state: JournalRunSnapshot) {
      const delivered = seen(state.items);
      if (
        delivered.length === lastAcknowledged.length &&
        delivered.every((id, i) => id === lastAcknowledged[i])
      )
        await input.close();
      else await closeInput(input, state);
    },
  };
}
