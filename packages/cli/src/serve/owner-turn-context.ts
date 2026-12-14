import { renderAcceptanceConditions } from "@zhixing-ai/core/advancement";
import type { ConversationDispatch } from "@zhixing-ai/core/contracts";
import { type TurnContextSection, SchedulerProvider, TaskListProvider } from "@zhixing-ai/core/context";
import type { TurnContext } from "@zhixing-ai/core/types";
import type { TaskStatusSummary } from "@zhixing-ai/core/scheduler";
import type { AdvancementController } from "@zhixing-ai/owner-services/advancement";

const SOURCE = "owner-turn-context";
type Context = NonNullable<TurnContext["ownerContext"]>;
type Scope = Pick<ConversationDispatch, "ingress" | "controlContext">;
export type CaptureTurnContext = (
  conversationId: string,
  ingress: Scope["ingress"],
) => Promise<{ source: string; block: string }[]>;

/** The owner signs exactly the prompt material in the assignment. Execution never reads another device's services. */
export function captureTurnContext(input: {
  readonly tasks: (conversationId: string) => Promise<import("@zhixing-ai/core/contracts").TaskListState>;
  readonly advancement: () => Pick<AdvancementController, "loadActiveSession"> | undefined;
  readonly scheduler?: () => TaskStatusSummary;
}): CaptureTurnContext {
  return async (conversationId, ingress) => {
    const snapshot = input.scheduler?.();
    const scheduler = snapshot && new SchedulerProvider(() => snapshot);
    const { items } = await input.tasks(conversationId);
    const tasks = new TaskListProvider(() => items);
    const session = ingress.turnOrigin?.advancementExecution
      ? undefined
      : await input.advancement()?.loadActiveSession(conversationId);
    const context: Context = {
      ...(scheduler?.shouldInject() && { scheduler: scheduler.render() }),
      ...(tasks.shouldInject() && { tasks: tasks.render() }),
      inProgress: items.some((task) => task.status === "in_progress"),
      ...(session?.status === "active" &&
        session.confirmedRubric && {
          acceptance: renderAcceptanceConditions(session.confirmedRubric.content),
        }),
    };
    return [{ source: SOURCE, block: JSON.stringify({ turnId: ingress.ingressId, ...context }) }];
  };
}

function section(value: unknown): value is TurnContextSection {
  return (
    !!value &&
    typeof value === "object" &&
    "title" in value &&
    "body" in value &&
    typeof value.title === "string" &&
    typeof value.body === "string"
  );
}

export function readTurnContext(work: Scope): Context | undefined {
  const rows = work.controlContext.filter((row) => row.source === SOURCE);
  if (!rows.length) return undefined;
  if (rows.length > 1) throw new Error("Duplicate owner turn context");
  const data = JSON.parse(rows[0]!.block);
  if (
    !data ||
    data.turnId !== work.ingress.ingressId ||
    typeof data.inProgress !== "boolean" ||
    (data.scheduler !== undefined && !section(data.scheduler)) ||
    (data.tasks !== undefined && !section(data.tasks)) ||
    (data.acceptance !== undefined && typeof data.acceptance !== "string")
  ) {
    throw new TypeError("Invalid owner turn context");
  }
  return Object.freeze({
    inProgress: data.inProgress,
    ...(data.scheduler && { scheduler: Object.freeze(data.scheduler) }),
    ...(data.tasks && { tasks: Object.freeze(data.tasks) }),
    ...(data.acceptance && { acceptance: data.acceptance }),
  });
}
