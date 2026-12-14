import type { ConfirmationDecision, ConfirmationRequest, ConfirmationResolutionSource } from "@zhixing-ai/core/confirmation";
import { canonicalize, confirmationDecisionDigest, type AssignmentInteractionOutcome } from "@zhixing-ai/core/protocol";
import { retryDurableObligation } from "./durable-obligation-retry.js";
import type { ToolDefinition } from "@zhixing-ai/core";
import type { IngressContext } from "@zhixing-ai/core/contracts";
import type { StreamFrameAppender } from "@zhixing-ai/core/protocol";
import {
  projectAssignmentInteractionStream,
  type ConversationAssignmentLedger,
} from "@zhixing-ai/executor";

/**
 * conversation/job 交互承载共享的底层耐久投影与副作用原语。交互的
 * 授权语义(surface ticket / channel grant)属于各域,不进入本文件。
 */

export interface AssignmentInteractionProjectionBinding {
  readonly projectionDomain: "conversation" | "job";
  readonly assignmentId: string;
  readonly ledger: ConversationAssignmentLedger;
  readonly stream: StreamFrameAppender;
  readonly streamMeta: {
    readonly turnOrigin?: NonNullable<IngressContext["turnOrigin"]>;
  };
  readonly signal?: AbortSignal;
}

/**
 * assignment 交互记录到执行流的投影所有者:同 assignment 串行冲刷,
 * 记录游标只是账本记录序号的可重建投影。
 */
export class AssignmentInteractionProjector {
  readonly #projectedRecordSeq = new Map<string, number>();
  readonly #drains = new Map<string, Promise<void>>();

  async drainAssignment(
    binding: AssignmentInteractionProjectionBinding,
  ): Promise<void> {
    const previous =
      this.#drains.get(binding.assignmentId) ?? Promise.resolve();
    const current = previous
      .catch(() => undefined)
      .then(() => this.#projectAssignment(binding));
    this.#drains.set(binding.assignmentId, current);
    try {
      await current;
    } finally {
      if (this.#drains.get(binding.assignmentId) === current) {
        this.#drains.delete(binding.assignmentId);
      }
    }
  }

  release(assignmentId: string): void {
    this.#projectedRecordSeq.delete(assignmentId);
  }

  async #projectAssignment(
    binding: AssignmentInteractionProjectionBinding,
  ): Promise<void> {
    const projection = await projectAssignmentInteractionStream({
      assignmentId: binding.assignmentId,
      ledger: binding.ledger,
      writer: binding.stream,
      meta: binding.streamMeta,
      afterRecordSeq: this.#projectedRecordSeq.get(binding.assignmentId),
      signal: binding.signal,
    });
    // Legacy interaction frames still go to the user. Only a ledger that
    // enabled durable stream projection can accept the corresponding receipts.
    if (
      binding.projectionDomain === "job" &&
      projection.projected > 0 &&
      await binding.ledger.interactionStreamProjectionEnabled(binding.assignmentId)
    ) {
      if (projection.receipts.length !== projection.projected) {
        throw new TypeError(
          "Job interaction stream requires durable projection receipts",
        );
      }
      await binding.ledger.markInteractionStreamProjected(
        binding.assignmentId,
        projection.receipts,
      );
    }
    this.#projectedRecordSeq.set(
      binding.assignmentId,
      projection.lastRecordSeq,
    );
  }
}

export interface AssignmentSideEffectBinding {
  readonly assignmentId: string;
  readonly ledger: ConversationAssignmentLedger;
}

export async function startAssignmentSideEffect(
  binding: AssignmentSideEffectBinding,
  tool: ToolDefinition,
  input: Record<string, unknown>,
): Promise<unknown> {
  const external = tool.boundaries?.some((boundary) =>
    boundary.boundaryType === "external-service" ||
    boundary.boundaryType === "messaging" ||
    boundary.boundaryType === "calendar" ||
    boundary.boundaryType === "financial"
  ) ?? false;
  const started = await binding.ledger.startSideEffect(binding.assignmentId, {
    kind: external ? "external-call" : "tool-mutation",
    toolName: tool.name,
    summary: `${tool.name}(${Object.keys(input).sort().join(",")})`,
    target: external
      ? "external-service"
      : tool.name === "Write" || tool.name === "Edit"
        ? "workspace-file"
        : "device-system",
  });
  return {
    binding,
    effectSeq: started.effectSeq,
  };
}

export async function finishAssignmentSideEffect(
  token: unknown,
  result: { readonly status: "ok" | "failed" | "aborted" },
): Promise<void> {
  if (!token || typeof token !== "object" || Array.isArray(token)) {
    throw new TypeError("Side-effect observer token is invalid");
  }
  const value = token as {
    binding?: AssignmentSideEffectBinding;
    effectSeq?: number;
  };
  if (!value.binding || !Number.isSafeInteger(value.effectSeq)) {
    throw new TypeError("Side-effect observer token is incomplete");
  }
  await value.binding.ledger.completeSideEffect(
    value.binding.assignmentId,
    value.effectSeq!,
    result,
  );
}

/** A request has a single delivery in flight, regardless of the source. */
export class BoundConfirmation<Binding> {
  #reply?: {
    kind: "authorized" | "replayed";
    outcome: AssignmentInteractionOutcome;
    completion: Promise<boolean>;
  };

  constructor(
    readonly binding: Binding,
    readonly request: ConfirmationRequest,
  ) {}

  get answer() {
    return this.#reply?.outcome;
  }

  get #recorded() {
    return this.#reply?.kind === "replayed" ? this.#reply.outcome : undefined;
  }

  async deliver(
    kind: "authorized" | "replayed",
    outcome: AssignmentInteractionOutcome,
    send: () => Promise<boolean> | boolean,
  ): Promise<boolean> {
    if (this.#reply) {
      if (canonicalize(this.#reply.outcome) !== canonicalize(outcome))
        throw new Error("Confirmation already has a different surface answer or channel decision");
      return this.#reply.completion;
    }
    const reply = { kind, outcome, completion: Promise.resolve().then(send) };
    this.#reply = reply;
    try {
      return await reply.completion;
    } finally {
      if (this.#reply === reply) this.#reply = undefined;
    }
  }

  // A failed observation leaves a read obligation on this request only.
  #inspect?: () => Promise<AssignmentInteractionOutcome | undefined>;

  async commit(input: {
    outcome: AssignmentInteractionOutcome;
    source: ConfirmationResolutionSource;
    current: () => boolean;
    prepare?: () => Promise<void>;
    commit: () => Promise<unknown>;
    read: () => Promise<AssignmentInteractionOutcome | undefined>;
    project?: (record: AssignmentInteractionOutcome, recovered: boolean) => Promise<void>;
  }): Promise<void | Extract<ConfirmationDecision, { kind: "deny" }>> {
    const { source, outcome, current } = input;
    const check = () => {
      if (!current()) throw new TypeError("Confirmation binding changed");
    };
    const inspect = async () => {
      const read = this.#inspect;
      if (!read) return;
      const budget = Math.max(1, Math.min(5000, this.request.expiresAt - this.request.createdAt));
      const prior = await retryDurableObligation(async () => {
        check();
        return read();
      }, AbortSignal.timeout(budget));
      check();
      if (!prior) this.#inspect = undefined;
      return prior;
    };

    // The executor already checked the lease for a ticket or channel offer.
    // Direct UI decisions must resolve an earlier attempt before staging a replacement.
    check();
    let prior = this.#recorded;
    if (!this.#reply && this.#inspect) prior = await inspect();
    if (!prior) {
      if (input.prepare) await input.prepare();
      check();
      try {
        await input.commit();
      } catch (failure) {
        this.#inspect = input.read;
        prior = await inspect().catch(() => undefined);
        if (!prior) throw failure;
      }
    }
    // Materialize the actual decision even when this callback is a timeout,
    // cancellation, or a conflicting answer that the broker must reject.
    if (current()) await input.project?.(prior ?? outcome, !!prior);
    if (!prior) return;
    if (source.kind === "expired" || source.kind === "cancel") {
      if (prior.t === "auto-resolved") return { kind: "deny", reason: prior.reason };
      if (prior.t === "answered" && !prior.decision.allowed) {
        const { reason } = prior.decision;
        const denial = { kind: "deny" as const, ...(reason !== undefined && { reason }) };
        if (confirmationDecisionDigest(this.request.id, denial) === prior.decisionDigest) return denial;
      }
      return;
    }
    if (canonicalize(prior) !== canonicalize(outcome))
      throw new Error("Interaction already has a different terminal result");
  }
}
