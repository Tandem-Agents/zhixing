import { AsyncLocalStorage } from "node:async_hooks";
import type {
  ConfirmationAdmissionDisposition,
  ConfirmationDecision,
  IConfirmationBroker,
  ConfirmationLifecycleObserver,
  ConfirmationRequest,
  ConfirmationResolutionSource,
} from "@zhixing-ai/core/confirmation";
import type { ToolDefinition, ToolSideEffectObserver } from "@zhixing-ai/core";
import type {
  AuthorityCallContext,
  ChannelInteractionGrant,
  IngressContext,
  TrustRuleHitFact,
  TrustSedimentFact,
} from "@zhixing-ai/core/contracts";
import {
  canonicalize,
  channelInteractionConfirmationDecision,
  confirmationDecisionDigest,
  surfaceTicketInteractionOutcome,
  type AssignmentInteractionOutcome,
  type StreamFrameAppender,
} from "@zhixing-ai/core/protocol";
import type {
  ConversationAssignmentLedger,
  InProcessAssignmentSubmission,
} from "@zhixing-ai/executor";
import {
  AssignmentInteractionProjector,
  BoundConfirmation,
  finishAssignmentSideEffect,
  startAssignmentSideEffect,
} from "./assignment-interaction-projection.js";
import {
  ConversationInteractionRuntimeUnavailableError,
  type ConversationInteractionAnswerPort,
} from "./durable-conversation-interactions.js";

type JobAnswer = Extract<AssignmentInteractionOutcome, { readonly t: "answered" }>;
const unattendedDenial = { t:"auto-resolved",decision:"denied",reason:"no-interactive-surface" } as const;
type WaitingJob = BoundConfirmation<DurableJobInteractionBinding>;

export interface DurableJobInteractionBinding {
  readonly assignmentId: string;
  readonly ledger: ConversationAssignmentLedger;
  readonly submission: InProcessAssignmentSubmission;
  readonly context: AuthorityCallContext;
  broker?: IConfirmationBroker;
  readonly stream: StreamFrameAppender;
  readonly streamMeta: {
    readonly turnOrigin?: NonNullable<IngressContext["turnOrigin"]>;
  };
  /** 只取消投影义务的 owner,不取消被投影的运行本身。 */
  readonly signal?: AbortSignal;
}

export class JobInteractionRuntimeUnavailableError extends Error {
  readonly retryable = true;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "JobInteractionRuntimeUnavailableError";
  }
}

/**
 * executor-owned 的 job 交互答复端口:owner relay 的 grant/无应答转交
 * 半边由它承接——进程内直连本实现,跨机经 mesh client/handler 到达
 * 同一实现。禁止 owner 或测试绕过端口直接操作 executor 账本。
 */
export interface JobInteractionGrantPort {
  deliverGrant(grant: ChannelInteractionGrant): Promise<void>;
  resolveNoInteractiveSurface(input: {
    readonly assignmentId: string;
    readonly requestId: string;
  }): Promise<void>;
}

export interface JobInteractionAnswerPort extends JobInteractionGrantPort {
  answerInteractionWithTicket(
    input: Parameters<
      ConversationInteractionAnswerPort["answerInteractionWithTicket"]
    >[0],
  ): Promise<void>;
}

/** Binds job confirmations and side effects to the executor ledger that owns the run. */
export class DurableJobInteractionCoordinator
  implements
    ToolSideEffectObserver,
    JobInteractionAnswerPort
{
  readonly #bindings = new AsyncLocalStorage<DurableJobInteractionBinding>();
  readonly #requests = new Map<string, WaitingJob>();
  readonly #projector = new AssignmentInteractionProjector();

  constructor(
    private readonly ledger: ConversationAssignmentLedger,
    private readonly wakeConvergence: (
      assignmentId: string,
      binding?: DurableJobInteractionBinding,
    ) => void = () => undefined,
  ) {}

  lifecycleObserverFor(
    binding: DurableJobInteractionBinding,
  ): ConfirmationLifecycleObserver {
    return {
      beforeRequest: (request, requester) => this.#beforeRequest(binding, request, requester),
      afterResolved: (request, decision, source) =>
        this.#afterResolved(binding, request, decision, source),
    };
  }

  withBinding<T>(
    binding: DurableJobInteractionBinding,
    operation: () => Promise<T>,
  ): Promise<T> {
    return this.#bindings.run(binding, operation);
  }

  async #beforeRequest(
    active: DurableJobInteractionBinding,
    request: ConfirmationRequest,
    requester?: { readonly brokerId: string },
  ): Promise<ConfirmationAdmissionDisposition> {
    const key = interactionKey(active.assignmentId, request.id);
    if (this.#requests.has(key)) {
      throw new Error(`Job interaction ${request.id} is already bound`);
    }
    const disposition = await active.ledger.requestInteraction(active.assignmentId, {
      requestId: request.id,
      toolName: request.tool,
      display: {
        title: request.display.title,
        lines: [canonicalize(request.display.body)],
      },
      issuedAt: new Date(request.createdAt).toISOString(),
      ttlMs: Math.max(0, request.expiresAt - request.createdAt),
      expiresAt: new Date(request.expiresAt).toISOString(),
    });
    if (!disposition.accepted) {
      const decision = {
        kind: "cancelled" as const,
        cause: "backpressure" as const,
      };
      await active.ledger.finishInteraction(
        active.assignmentId,
        request.id,
        jobInteractionOutcome(request.id, decision, { kind: "backpressure" }),
      );
      this.wakeConvergence(active.assignmentId, active);
      return { accepted: false, decision };
    }
    this.#requests.set(key, new BoundConfirmation(active, request));
    this.wakeConvergence(active.assignmentId, active);
    return { accepted: true, ...(active.broker && requester?.brokerId === active.broker.id
      ? { delivery: "durable" as const } : {}) };
  }

  async #afterResolved(
    expected: DurableJobInteractionBinding,
    request: ConfirmationRequest,
    decision: ConfirmationDecision,
    source: ConfirmationResolutionSource,
  ): ReturnType<ConfirmationLifecycleObserver["afterResolved"]> {
    const key = interactionKey(expected.assignmentId, request.id);
    const active = this.#requests.get(key);
    if (active?.binding !== expected || active.request !== request) {
      throw new Error(`Job interaction ${request.id} has no durable binding`);
    }
    const outcome = jobInteractionOutcome(
      request.id,
      decision,
      source,
      active.answer?.t === "answered" ? active.answer : undefined,
    );
    const result = await active.commit({
      source,
      outcome,
      current: () => this.#requests.get(key) === active,
      commit: () => expected.ledger.finishInteraction(expected.assignmentId, request.id, outcome),
      read: () => expected.ledger.jobInteractionOutcome(expected.assignmentId, request.id),
    });
    if (this.#requests.get(key) === active) {
      this.#requests.delete(key);
      this.wakeConvergence(expected.assignmentId, expected);
    }
    return result;
  }

  #target(assignmentId: string, requestId: string) {
    const key = interactionKey(assignmentId, requestId);
    const slot = this.#requests.get(key);
    return { assignmentId, requestId, slot, current: () => this.#requests.get(key) === slot };
  }

  /** All routes deliver to the same request. A durable receipt without a
   * local waiter only needs to wake projection and mirror recovery. */
  async #deliver(
    target: { assignmentId: string; requestId: string; slot?: WaitingJob; current: () => boolean },
    kind: "authorized" | "replayed",
    outcome: AssignmentInteractionOutcome | undefined,
    decision?: ConfirmationDecision,
  ): Promise<boolean> {
    const { assignmentId, requestId, slot, current } = target;
    const broker = slot?.binding.broker;
    const matching = decision
      ? outcome?.t === "answered"
      : outcome?.t === "auto-resolved" && outcome.reason === "no-interactive-surface";
    if (!slot || !current() || !broker || !matching || !outcome) {
      if (kind !== "replayed") return false;
      this.wakeConvergence(assignmentId, current() ? slot?.binding : undefined);
      return true;
    }
    const delivered = await slot.deliver(kind, outcome, () => {
      if (!current()) return false;
      return decision
        ? (broker.resolveDurably?.(requestId, decision) ?? false)
        : (broker.resolveNonInteractiveDurably?.(requestId) ?? false);
    });
    return delivered || (kind === "replayed" && !current());
  }

  async answerInteractionWithTicket(
    input: Parameters<ConversationInteractionAnswerPort["answerInteractionWithTicket"]>[0],
  ): Promise<void> {
    const target = this.#target(input.assignmentId, input.requestId);
    const prepared = await this.ledger.prepareInteractionAnswerFromSurface(input);
    const outcome =
      prepared.kind === "authorized"
        ? surfaceTicketInteractionOutcome({ requestId: input.requestId, ...prepared })
        : prepared.result.kind === "allow-once"
          ? prepared.result.outcome
          : undefined;
    const delivered = await this.#deliver(
      target,
      prepared.kind,
      outcome,
      prepared.kind === "authorized" ? prepared.decision : input.decision,
    );
    if (!delivered)
      throw new ConversationInteractionRuntimeUnavailableError(
        "Job interaction request is not yet restored in the executor runtime",
      );
    if (
      prepared.kind !== "replayed" &&
      (await this.ledger.prepareInteractionAnswerFromSurface(input)).kind !== "replayed"
    ) {
      throw new Error("Job surface answer did not reach a durable terminal result");
    }
  }

  async deliverGrant(grant: ChannelInteractionGrant): Promise<void> {
    const { assignmentId, interactionRequestId: requestId } = grant;
    const input = { assignmentId, requestId, grant };
    const target = this.#target(assignmentId, requestId);
    const prepared = await this.ledger.prepareInteractionAnswerFromChannel(input);
    const outcome =
      prepared.kind === "authorized"
        ? prepared.outcome
        : prepared.result.kind === "allow-once"
          ? prepared.result.outcome
          : undefined;
    const delivered = await this.#deliver(
      target,
      prepared.kind,
      outcome,
      outcome?.t === "answered" ? channelInteractionConfirmationDecision(grant.decision) : undefined,
    );
    if (!delivered)
      throw new JobInteractionRuntimeUnavailableError(
        "Job interaction request is not yet restored in the executor runtime",
      );
    if (
      prepared.kind !== "replayed" &&
      (await this.ledger.prepareInteractionAnswerFromChannel(input)).kind !== "replayed"
    ) {
      throw new Error("Job grant did not reach a durable terminal result");
    }
  }

  async resolveNoInteractiveSurface(input: {
    readonly assignmentId: string;
    readonly requestId: string;
  }): Promise<void> {
    const { assignmentId, requestId } = input;
    const target = this.#target(assignmentId, requestId);
    const recorded = await this.ledger.jobInteractionOutcome(assignmentId, requestId);
    if (await this.#deliver(target, recorded ? "replayed" : "authorized", recorded ?? unattendedDenial))
      return;
    // A concurrent resolver can close the broker while the ledger read is in flight.
    const settled = await this.ledger.jobInteractionOutcome(assignmentId, requestId);
    if (settled && (await this.#deliver(target, "replayed", settled))) return;
    throw new JobInteractionRuntimeUnavailableError(
      "Job interaction request is not yet restored in the executor runtime",
    );
  }

  /**
   * 在当前耐久 job 指派内记一条信任沉淀，随同一条镜像链回到 owner：镜像冲刷交给收束
   * 循环（与交互结果同一义务），因此这里只报已记录、不报已接纳。不在 job 指派内返回
   * undefined。
   */
  async recordTrustSediment(sediment: TrustSedimentFact): Promise<
    { readonly assignmentId: string; readonly requestId: string; readonly mirrored: boolean } | undefined
  > {
    const active = this.#bindings.getStore();
    if (!active) return undefined;
    const recorded = await active.ledger.recordTrustSediment(active.assignmentId, sediment);
    this.wakeConvergence(active.assignmentId, active);
    return { assignmentId: active.assignmentId, requestId: recorded.requestId, mirrored: false };
  }

  /**
   * 在当前耐久 job 指派内记一条规则命中，随同一条镜像链回到 owner：只写台账，由收束循环的
   * 既有镜像义务带回，不为每次命中唤醒。不在 job 指派内返回 undefined。
   */
  async recordTrustRuleHit(hit: TrustRuleHitFact): Promise<
    { readonly assignmentId: string; readonly requestId: string } | undefined
  > {
    const active = this.#bindings.getStore();
    if (!active) return undefined;
    const recorded = await active.ledger.recordTrustRuleHit(active.assignmentId, hit);
    return { assignmentId: active.assignmentId, requestId: recorded.requestId };
  }

  async drainAssignment(binding: DurableJobInteractionBinding): Promise<void> {
    await this.#projector.drainAssignment({
      ...binding,
      projectionDomain: "job",
    });
  }

  releaseAssignment(assignmentId: string): void {
    for (const [key, { binding }] of this.#requests) {
      if (binding.assignmentId === assignmentId) {
        this.#requests.delete(key);
      }
    }
    this.#projector.release(assignmentId);
  }

  async start(
    tool: ToolDefinition,
    input: Record<string, unknown>,
  ): Promise<unknown> {
    return startAssignmentSideEffect(this.#requireActive(), tool, input);
  }

  async finish(
    token: unknown,
    result: { readonly status: "ok" | "failed" | "aborted" },
  ): Promise<void> {
    await finishAssignmentSideEffect(token, result);
  }

  #requireActive(): DurableJobInteractionBinding {
    const active = this.#bindings.getStore();
    if (!active) {
      throw new Error("Job confirmation has no active durable assignment");
    }
    return active;
  }
}

function interactionKey(assignmentId: string, requestId: string): string {
  return canonicalize([assignmentId, requestId]);
}

function jobInteractionOutcome(
  requestId: string,
  decision: ConfirmationDecision,
  source: ConfirmationResolutionSource,
  answer?: JobAnswer,
): AssignmentInteractionOutcome {
  if (source.kind === "expired" || decision.kind === "expired") {
    return { t: "expired" };
  }
  if (source.kind === "non-interactive") {
    if (decision.kind !== "deny") {
      throw new Error("Non-interactive durable job confirmations must fail closed");
    }
    return unattendedDenial;
  }
  if (source.kind === "backpressure" || source.kind === "cancel") {
    return {
      t: "cancelled",
      via: source.kind === "backpressure" ? "backpressure" : "run-end",
    };
  }
  if (source.kind !== "surface") {
    throw new Error("Job confirmation resolution source is invalid");
  }
  if (!answer || answer.decisionDigest !== confirmationDecisionDigest(requestId, decision)) {
    throw new Error("Job interaction decision lacks a matching durable authority");
  }
  return answer;
}
