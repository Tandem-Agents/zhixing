import type {
  BudgetLease,
  StructuredEngineError,
  FactEvent,
  JournalRunSnapshot,
  ModelPort,
  PolicyAuthorizationContext,
  PolicyDecision,
  PolicyGate,
  ToolActivity,
} from "@zhixing-ai/agent-engine";
import { ADVANCEMENT_PROPOSAL_TOOL } from "@zhixing-ai/core/advancement/proposal-identity";
import { runMessages, inputIds } from "./engine-transcript.js";
import { getAbortReason } from "@zhixing-ai/core/interrupt";
import { modelAttemptUsageId, type ModelCallResourceMeter } from "@zhixing-ai/core/contracts";
import type { RunResult } from "@zhixing-ai/core/types";
import { modelConsumption, toTokenUsage, AgentError, buildRunRecord, type AgentErrorType, type AgentResult, type Message } from "@zhixing-ai/core/types";
import { classifyProviderError, getRecoveryStrategy, isResourceBudgetExceeded, sanitizeProviderErrorMessage } from "@zhixing-ai/core/resilience";
import { runContextStorage, type RuntimeInvocation } from "@zhixing-ai/orchestrator/runtime";
import type { RunTurnOptions } from "@zhixing-ai/owner-kernel/types";

export type ControlTests = ReadonlyMap<string, (args: Record<string, unknown>) => string | undefined>;
/** A reserved control stays exclusive even if it was not granted or installed. */
export function proposalWindow(root: string, options: RunTurnOptions, controls: ControlTests) {
  const known = (name: string) => name === ADVANCEMENT_PROPOSAL_TOOL || controls.has(name);
  function eligible(runId: string, prior: ToolActivity | undefined, selected?: string) {
    return runId === root && prior === "none" &&
      options.turnContext?.turnOrigin?.enabledControls?.some(
        (name) => controls.has(name) && (!selected || name === selected),
      ) === true;
  }
  const reason = "This batch has an exclusive or invalid advancement proposal.";
  const denyStart: NonNullable<PolicyGate["denyStart"]> = (toolName, attempt) =>
    !known(toolName) && attempt.closedCalls.some(call => known(call.name)) ? reason : undefined;
  function authorize(ctx: PolicyAuthorizationContext, decision: PolicyDecision): PolicyDecision {
    if (decision.decision === "deny") return decision;
    const proposals = ctx.attempt?.closedCalls.filter(({ name }) => known(name)) ?? [];
    if (!proposals.length && !known(ctx.toolName)) return decision;
    const proposal = proposals[0];
    if (
      !proposal || proposals.length !== 1 || proposal.callKey !== ctx.callKey ||
      proposal.name !== ctx.toolName ||
      !eligible(ctx.runId, ctx.attempt?.priorToolActivity, ctx.toolName) ||
      controls.get(ctx.toolName)?.({ ...ctx.args })
    ) {
      return { decision: "deny", reason, policyRev: decision.policyRev };
    }
    return { ...decision, terminateAfterCall: true };
  }
  return { eligible, authorize, denyStart };
}

/** Keep the provider's frame identity, signed blocks and progress stream intact.
 * Only the executable release of an individual proposal is deferred. */
export function conversationModelPort(
  port: ModelPort,
  options: RunTurnOptions,
  window: ReturnType<typeof proposalWindow>,
): ModelPort {
  return {
    canContinue: port.canContinue.bind(port),
    normalizeToolSchema: port.normalizeToolSchema?.bind(port),
    supportsModality: port.supportsModality?.bind(port),
    steerInFlight: port.steerInFlight?.bind(port),
    formatToolCallId: port.formatToolCallId?.bind(port),
    countInputTokensUpperBound: port.countInputTokensUpperBound?.bind(port),
    ...((port.beforeStream || options.engineRun?.authorize) && {
      async beforeStream(request: Parameters<ModelPort["stream"]>[0]) {
        const ready = await port.beforeStream?.(request);
        const check = await options.engineRun?.authorize?.();
        return () => { ready?.(); check?.(); };
      },
    }),
    stream(request) {
      const hold = window.eligible(request.runId, request.priorToolActivity);
      const source = port.stream(request);
      if (!hold) return source;
      return (async function* () {
        for await (const frame of source)
          yield frame.type === "tool_call_end" ? { ...frame, release: "after_turn" as const } : frame;
      })();
    },
  };
}

export function conversationPolicy(
  base: PolicyGate,
  options: RunTurnOptions,
  authorityId: string,
  window: ReturnType<typeof proposalWindow>,
): PolicyGate {
  const check = async (
    ctx: PolicyAuthorizationContext & { readonly approvedRequestId?: string },
    acquire: boolean,
  ) => {
    const current =
      acquire && base.reauthorizeOnAcquire
        ? await base.reauthorizeOnAcquire(ctx)
        : await base.authorize(ctx);
    const decision = window.authorize(ctx, current);
    if (decision.decision !== "require_approval") return decision;
    return {
      ...decision,
      ticket: {
        subject: options.surfacePrincipal,
        ...decision.ticket,
        requestedAtMs: decision.ticket.requestedAtMs ?? Date.now(),
      },
    };
  };
  return {
    authorityId: base.authorityId ?? authorityId,
    denyStart: (...args) => window.denyStart(...args) ?? base.denyStart?.(...args),
    ...(base.policyRev ? { policyRev: base.policyRev.bind(base) } : {}),
    ...(base.revokeTool ? { revokeTool: base.revokeTool.bind(base) } : {}),
    authorize: (ctx) => check(ctx, false),
    ...(base.reauthorizeOnAcquire
      ? {
          reauthorizeOnAcquire: (
            ctx: PolicyAuthorizationContext & { readonly approvedRequestId?: string },
          ) => check(ctx, true),
        }
      : {}),
  };
}

/** Only live handles belong here. Amounts, attempt identity, deadline and payer stay in the engine. */
export function scopedMeter(
  scope: NonNullable<PolicyAuthorizationContext["modelCharges"]>,
  authorize?: NonNullable<RunTurnOptions["engineRun"]>["authorize"],
): ModelCallResourceMeter {
  type Receipt = Awaited<ReturnType<ModelCallResourceMeter["reserve"]>>;
  const pending = new Map<string, NonNullable<Receipt["close"]>>();
  return {
    async reserve({ tokenUpperBound, maxOutputTokens = 0, minOutputTokens, signal }) {
      const call = await scope.reserve({
        estimatedInputTokens: tokenUpperBound - maxOutputTokens, effectiveMaxOutputTokens: maxOutputTokens, minOutputTokens, abortSignal: signal,
      });
      const close: NonNullable<Receipt["close"]> = async usage => {
        pending.delete(call.attemptId);
        await call.finish(usage);
      };
      pending.set(call.attemptId, close);
      return {
        usageId: call.attemptId, close, observer: call.observer, maxOutputTokens: call.effectiveMaxOutputTokens,
        async enter(begin) {
          const check = await authorize?.();
          return call.enter(begin, check ?? undefined);
        },
      };
    },
    async consume({ usageId, tokens }) {
      const close = pending.get(usageId);
      if (!close) throw new Error("Missing reserved model call");
      await close({ totalInputTokens: tokens, uncachedInputTokens: tokens, outputTokens: 0,
        cacheReadTokens: 0, cacheWriteTokens: 0, authoritative: true });
    },
  };
}

export function assignmentBudget(options: RunTurnOptions): BudgetLease {
  const meter = options.modelCallResourceMeter!;
  const assignmentId = options.assignmentId;
  // Only non-recoverable delegated runs need live handles. Assignment
  // receipts are always addressed by the original run and attempt.
  type Reservation = Awaited<ReturnType<ModelCallResourceMeter["reserve"]>>;
  const local = assignmentId ? undefined : new Map<string, Reservation>();
  const metering = runContextStorage.getStore()?.modelCallMetering;
  const next = metering?.meter === meter ? metering.nextCallIndex : undefined;
  const finish = async (id: string, reading: Parameters<NonNullable<Reservation["close"]>>[0], quote: number) => {
    const receipt = local?.get(id);
    if (receipt?.close) await receipt.close(reading);
    else {
      const charge = reading === "undelivered" ? { tokens: 0 } : modelConsumption(reading, quote);
      if (charge) {
        const usageId = assignmentId ? modelAttemptUsageId(assignmentId, id) : receipt?.usageId;
        if (!usageId) throw new Error("Missing model reservation identity");
        await meter.consume({ usageId, ...charge });
      }
    }
    local?.delete(id);
  };
  return {
    authorityId: assignmentId,
    snapshot() {
      const budget = meter.budgetSnapshot?.();
      return {
        hardBudget: budget !== undefined,
        maxTotalTokens: budget?.leaseMaxTokens,
        consumedTokens: (budget?.committedTokens ?? 0) - (budget?.pendingTokens ?? 0),
        reservedPendingTokens: budget?.pendingTokens ?? 0,
        consumedCostMicros: 0,
        reservedPendingCostMicros: 0,
      };
    },
    async reserve(request) {
      const tokens = request.estimatedInputTokens + request.effectiveMaxOutputTokens;
      const key = { attemptId: request.attemptId, ...(!assignmentId && next && { callIndex: next() }) };
      try {
        const receipt = await meter.reserve({ ...key, tokenUpperBound: tokens, signal: request.abortSignal,
          maxOutputTokens: request.effectiveMaxOutputTokens, minOutputTokens: request.effectiveMaxOutputTokens });
        local?.set(request.attemptId, receipt);
        return { granted: true, reservedTokens: tokens, enter: receipt.enter, observer: receipt.observer };
      } catch (error) {
        // A protocol refusal certifies that this identity has no hold.
        // Unknown transport outcomes still require withdrawal by the original key.
        if (!isResourceBudgetExceeded(error)) throw error;
        return { granted: false, reason: "budget_exceeded", reservedTokens: 0 };
      }
    },
    settle({ attemptId, usage, terminalUsageMissing, reservedTokens }) {
      const reading = terminalUsageMissing && usage ? { ...usage, authoritative: false } : usage;
      return finish(attemptId, reading, reservedTokens ?? (terminalUsageMissing ? Infinity : 0));
    },
    releaseUndelivered: (attemptId) => finish(attemptId, "undelivered", 0),
  };
}

export function idleTimeout(error?: StructuredEngineError) {
  const detail = error?.details;
  if (error?.code === "deadline_exceeded" && detail?.kind === "model_idle_timeout" &&
      typeof detail.timeoutMs === "number" && typeof detail.framesReceived === "number" &&
      typeof detail.idleMs === "number") {
    return {
      kind: "idle-timeout" as const, timeoutMs: detail.timeoutMs,
      elapsedSinceLastChunkMs: detail.idleMs, chunksReceived: detail.framesReceived,
    };
  }
}

export function modelError(error?: StructuredEngineError): AgentErrorType {
  const kind = error?.details?.category;
  if (typeof kind === "string" && kind !== "unknown" && getRecoveryStrategy(kind as AgentErrorType)?.action)
    return kind as AgentErrorType;
  return typeof error?.details?.status === "number" ? classifyProviderError({ status: error.details.status }) : "provider_error";
}

/** Display only the engine's committed transport decisions. Rebuild an unfinished
 * delay from the prefix, without re-emitting old notifications after a handoff. */
export function retryFeedback(bus: RuntimeInvocation["eventBus"], prefix?: readonly FactEvent[]) {
  if (!bus) return;
  let pending: { step: number; errorType: AgentErrorType; attemptsTaken: number; totalDelayMs: number } | undefined;
  function observe(event: Extract<FactEvent, { type: "budget_updated" }>, live = true) {
    const { retry } = event;
    if (retry) {
      const previous = pending;
      pending = undefined;
      const plan = retry.backoff;
      if (!plan) return;
      const error = retry.failure?.error;
      const errorType = modelError(error);
      if ("stopped" in plan) {
        if (live) return bus?.emit("retry:exhausted", {
          errorType, totalAttempts: retry.used, lastError: sanitizeProviderErrorMessage(error?.message ?? plan.stopped),
        });
        return;
      }
      const totalDelayMs = (previous?.step === retry.step ? previous.totalDelayMs : 0) + plan.delayMs;
      pending = { step: retry.step, attemptsTaken: retry.used, errorType, totalDelayMs };
      if (live) return bus?.emit("retry:attempt", {
        errorType, attempt: retry.used, maxRetries: plan.maxRetries, delayMs: plan.delayMs, willRetry: true,
      });
    } else if (pending && event.attemptId && event.completedStep === pending.step) {
      const { errorType, attemptsTaken, totalDelayMs } = pending;
      pending = undefined;
      if (live) return bus?.emit("retry:success", { errorType, attemptsTaken, totalDelayMs });
    }
  }
  if (prefix) for (const fact of prefix) if (fact.type === "budget_updated") observe(fact, false);
  return observe;
}

export function projectTerminal(
  snapshot: JournalRunSnapshot,
  input: Message,
  options: RunTurnOptions,
  maxTurns = 100,
  startTime = Date.now(),
): RunResult {
  const terminal = snapshot.terminal;
  const start = snapshot.items.findIndex(
    (item) => item.kind === "user_input" && item.commandId === snapshot.openInputId,
  );
  if (!terminal || start < 0) throw new Error("Missing authoritative turn or terminal");
  const newMessages = runMessages(
    snapshot.items.slice(start + 1),
    options.turnContext?.turnOrigin?.enabledControls,
  );
  const last = newMessages.findLast((message) => message.role === "assistant");
  const usage = toTokenUsage(terminal.usage);
  const proposal =
    terminal.status === "completed" &&
    terminal.settlements.some(
      (result) =>
        result.toolName === ADVANCEMENT_PROPOSAL_TOOL &&
        result.triggeredTerminateAfterCall &&
        result.executionStarted &&
        !result.isError,
    );
  const pendingPostTurnControl = proposal
    ? { intent: { kind: "propose_advancement" as const } }
    : undefined;
  const timestamp = options.assignmentIssuedAt ?? new Date(startTime).toISOString();
  let agentResult: AgentResult;
  switch (terminal.status) {
    case "completed":
      if (!last) throw new Error("A completed turn has no assistant message");
      agentResult = { reason: "completed", message: last, usage };
      break;
    case "cancelled": {
      const reason = options.abortSignal && getAbortReason(options.abortSignal);
      agentResult = { reason: "aborted", ...(reason && { abortReason: reason }), usage };
      break;
    }
    default: {
      const code = terminal.error?.code;
      const idle = terminal.status === "limit_exceeded" && idleTimeout(terminal.error);
      if (idle) {
        agentResult = { reason: "aborted", usage, abortReason: idle };
      } else if (terminal.status === "limit_exceeded" && code === "step_limit_exceeded") {
        agentResult = { reason: "max_turns", maxTurns, usage };
      } else {
        const cause = terminal.settlements.some((s) => s.terminateCallFailed)
          ? "tool_error"
          : code === "context_overflow"
            ? "context_overflow"
            : code === "model_error"
              ? modelError(terminal.error)
              : code === "deadline_exceeded"
                ? "timeout"
                : "tool_error";
        agentResult = {
          reason: "error",
          usage,
          error: new AgentError(
            terminal.error?.message ?? terminal.status,
            cause,
            getRecoveryStrategy(cause).action === "retry",
          ),
        };
      }
    }
  }
  return {
    agentResult,
    runRecord: {
      ...buildRunRecord({
        userMessage: input,
        newMessages,
        agentResult,
        timestamp,
        source: options.source,
        advancement: options.advancement,
      }),
      ...(pendingPostTurnControl ? { postTurnControl: pendingPostTurnControl } : {}),
    },
    ...(pendingPostTurnControl ? { pendingPostTurnControl } : {}),
    engineTerminal: {
      runId: terminal.runId,
      terminalSeq: terminal.terminalSeq,
      uncertain: terminal.status === "uncertain",
      ...(terminal.error && { code: terminal.error.code }),
      toolCalls: terminal.settlements.filter((s) => s.executionStarted).length,
      unconsumedInputIds: terminal.unconsumedInputs.flatMap(inputIds),
    },
    newMessages,
    durationMs: Math.max(0, Date.now() - Date.parse(timestamp)),
  };
}
