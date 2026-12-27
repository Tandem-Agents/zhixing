import { randomUUID } from "node:crypto";
import {
  computeCompactionBasePrefixDigest,
  computeModelOriginKey,
  sliceFromLatestAdoptedCompaction,
  type CanonicalItem,
  type StepItems,
  type ContextTransformPort,
  type CreateAgentEngineOptions,
  type EngineControlSurface,
  type FileTransactionalJournal,
  type ModelPort,
  computeFrozenRequestUpperBoundTokens,
  requestContainsMediaParts,
} from "@zhixing-ai/agent-engine/durable";
import {
  buildRunRecord,
  copyProviderMetadata,
  ModelResponse,
  toTokenUsage,
  extractText,
  type LLMProvider,
  type RunResult,
  type ThinkingConfig,
  type AgentResult,
  validatePreSendCompatibility,
} from "@zhixing-ai/core/types";
import { getAbortReason, DEFAULT_WATCHDOG_POLICY } from "@zhixing-ai/core/interrupt";
import {
  type RuntimeInvocation,
  type RuntimeExecution,
  runContextStorage,
  projectAgentYieldToKernelRunEvent,
} from "@zhixing-ai/orchestrator/runtime";
import type { RunTurnOptions } from "@zhixing-ai/owner-kernel/types";
import { buildCompactSummaryPair } from "@zhixing-ai/core/context";
import { bindDelivery, type Delivery } from "./delivery.js";
import { scopedMeter } from "./engine-session.js";
import { bindTools, type ToolAdapter } from "./host-tools.js";
import { observeTask, taskName } from "./foreground.js";
import { executeBoundRun, executionAuthority, deliverTerminal } from "./engine-driver.js";
import { digest, openingMessages, modelTarget, runMessages } from "./engine-transcript.js";

export interface ExecutionPorts {
  readonly model: (
    provider: LLMProvider,
    options: { thinking?: ThinkingConfig; project?: RuntimeInvocation["project"];
      beforeSend?: (request: import("@zhixing-ai/core/types").ChatRequest) => Promise<void> },
  ) => ModelPort;
  readonly tools: ToolAdapter;
  readonly readEffectReceipt?: CreateAgentEngineOptions["readEffectReceipt"];
  readonly journal?: FileTransactionalJournal;
  readonly spillPort?: CreateAgentEngineOptions["spillPort"];
  readonly locks?: CreateAgentEngineOptions["lockCoordinator"];
  readonly createEngine?: (options: CreateAgentEngineOptions) => EngineControlSurface;
}

export function createRuntimeExecution(ports: ExecutionPorts): RuntimeExecution {
  const { journal } = ports;
  return {
    ...(journal && {
      authority: executionAuthority(journal, ports.spillPort, ports.readEffectReceipt),
      async deliver(envelope: RuntimeInvocation["envelope"]) {
        const input = envelope.modelInput.messages.at(-1);
        if (!input || input.role !== "user") throw Error("缺少已封存委托的输入");
        return deliverTerminal(journal, runOptions(envelope), input);
      },
    }),
    run: (request) => invoke(request, ports),
  };
}

function runOptions(envelope: RuntimeInvocation["envelope"]): RunTurnOptions {
  return { ...envelope.identity, ...envelope.control, ...envelope.correctness };
}

function beforeSend(request: RuntimeInvocation, child = false) {
  return async (current: import("@zhixing-ai/core/types").ChatRequest) => {
    const bus = child ? runContextStorage.getStore()?.bus : request.eventBus;
    await bus?.emit("llm:request_start", {
      model: current.model,
      messageCount: current.messages.length,
      messages: current.messages,
      systemPrompt: current.systemPrompt,
      hasTools: !!current.tools?.length,
      tools: current.tools ?? [],
    });
  };
}

function observingProvider(request: RuntimeInvocation, child = false): LLMProvider {
  const { provider } = request;
  return {
    id: provider.id,
    models: provider.models,
    ...copyProviderMetadata(provider),
    // The resolved role may override a catalogue default. Preserve any
    // explicit connection constraint along with the run-level image gate.
    ...(request.inputCapabilities && { modelInputCapabilities: {
      [request.model]: request.inputCapabilities, ...provider.modelInputCapabilities,
    } }),
    async *chat(input, observeUsage) {
      const { abortSignal, model } = input;
      const bus = child ? runContextStorage.getStore()?.bus : request.eventBus;
      const started = Date.now();
      const response = new ModelResponse();
      let failure: Extract<import("@zhixing-ai/core/types").StreamEvent, { type: "error" }> | undefined;
      let closed = false;
      const stop = () => { void finish().catch(() => {}); };
      const finish = async () => {
        if (closed) return;
        closed = true;
        abortSignal?.removeEventListener("abort", stop);
        const { end, reading } = response;
        const usageReported = reading?.authoritative === true;
        const usage = reading ? toTokenUsage(reading) : { inputTokens: 0, outputTokens: 0 };
        const record = async () => {
          if (end && !child) request.onResponse?.(usageReported ? { ...usage } : undefined);
        };
        // Start every observation before waiting. A failed or pending
        // protocol sink still fences writes at the engine boundary.
        await Promise.all([
          record(),
          failure ? bus?.emit("llm:stream_event", {
            ...failure, error: Object.assign(new Error(failure.error.message), { name: failure.error.name }),
            ...(failure.attemptUsage && { attemptUsage: { ...failure.attemptUsage } }),
          }) : end && !response.error && bus?.emit("llm:stream_event", structuredClone(end)),
          bus?.emit("llm:request_end", {
            model, duration: Date.now() - started, usage, usageReported, stopReason: end?.stopReason ?? "end_turn",
          }),
        ]);
      };
      abortSignal?.addEventListener("abort", stop, { once: true });
      try {
        if (abortSignal?.aborted) return;
        for await (const event of provider.chat(input)) {
          if (abortSignal?.aborted) return;
          const before = response.reading;
          let visible: boolean;
          try { visible = response.accept(event); }
          finally {
            // A reading survives even a local projection or size failure.
            const received = response.reading;
            if (received && received !== before) observeUsage?.(received);
          }
          if (event.type === "error" && visible && !closed) {
            // The transport owns the cause, which can be a live connection.
            // Publish its diagnostic only once the engine has the original.
            failure = event;
          } else if (event.type !== "message_end" && event.type !== "usage" && visible && !closed) {
            await bus?.emit("llm:stream_event", structuredClone(event));
            if (abortSignal?.aborted) return;
          }
          // Never run a terminal observer ahead of the engine's receipt.
          // A later trailer may still dispute this first bill.
          yield event;
        }
      } finally {
        await finish();
      }
    },
  };
}

function windowStrategy(
  request: RuntimeInvocation,
  delivery: Delivery,
  openingIndex: number,
): ContextTransformPort | undefined {
  if (!request.prepareWindow) return;
  let activate: (() => Promise<void>) | undefined;
  const prepare = async (ctx: StepItems) => {
    activate = undefined;
    const active = sliceFromLatestAdoptedCompaction(ctx.items, openingIndex);
    const checkpoint = active[0]?.kind === "compaction_checkpoint" ? active[0] : undefined;
    const prior = checkpoint && delivery.acceptedWindow(checkpoint);
    const items: CanonicalItem[] = [];
    const ends: number[] = [];
    for (const item of active) {
      if (
        item.kind === "context_delta" ||
        item.kind === "compaction_checkpoint" ||
        (item.kind === "tool_settlement" && item.nested)
      )
        continue;
      if (item.kind === "tool_settlement" && items.at(-1)?.kind === "tool_settlement") ends.pop();
      ends.push(item.seq);
      items.push(item);
    }
    const messages = runMessages(items);
    if (prior) messages.unshift(...buildCompactSummaryPair(prior.summary));
    const prepare = () => request.prepareWindow!(messages, ctx.step - 1, prior, ctx.abortSignal);
    const scope = runContextStorage.getStore();
    const result = await (scope && ctx.modelCharges ? runContextStorage.run({
      ...scope, modelCallMetering: { meter: scopedMeter(ctx.modelCharges, request.envelope.control.engineRun?.authorize) },
    }, prepare) : prepare());
    if (!result) return;
    const end = ends[result.lastRemoved - (prior ? 2 : 0)];
    if (end === undefined || (checkpoint && end < checkpoint.cutBeforeSeq)) return;
    const cutBeforeSeq = end + 1;
    const basePrefixDigest = computeCompactionBasePrefixDigest(ctx.items, cutBeforeSeq);
    await delivery.window(basePrefixDigest, result.compact, checkpoint);
    activate = result.activate;
    return {
      cutBeforeSeq,
      summaryText: result.compact.summary,
      branchId: ctx.branchId,
      policyRev: ctx.policyRev,
      modelOriginKey: computeModelOriginKey(ctx.target),
      basePrefixDigest,
    };
  };
  return {
    id: "conversation-window",
    async beforeProjection(ctx) {
      const compactionCandidate = await prepare(ctx);
      return { compactionCandidate };
    },
    onContextOverflow: prepare,
    onCompactionAdopted: () => activate?.(),
  };
}

async function invoke(request: RuntimeInvocation, ports: ExecutionPorts): Promise<RunResult> {
  const { envelope, provider, model, messages, eventBus: bus } = request;
  const input = envelope.modelInput.messages.at(-1) ?? messages.at(-1);
  if (!input) throw Error("Missing run input");
  const options = runOptions(envelope);
  const journal = options.engineRun ? ports.journal : undefined;
  const signal = options.abortSignal;
  const watchdog = envelope.control.watchdog ?? DEFAULT_WATCHDOG_POLICY;
  const started = Date.now();
  let stoppedAt = signal?.aborted ? performance.now() : undefined;
  const stopped = () => {
    stoppedAt = performance.now();
  };
  let turns = 0;
  await bus?.emit("agent:run_start", { prompt: extractText(input) });
  const finish = async (out: RunResult) => {
    const result =
      out.agentResult.reason === "aborted"
        ? {
            ...out.agentResult,
            exitDelayMs: stoppedAt === undefined ? 0 : performance.now() - stoppedAt,
          }
        : out.agentResult;
    if (result.reason === "aborted")
      await bus?.emit("interrupt:fired", {
        reason: result.abortReason ?? null,
        interruptedTurnIndex: turns,
        toolGraceMs: 0,
        exitDelayMs: result.exitDelayMs,
      });
    await bus?.emit("agent:run_end", {
      reason: result.reason,
      usage: result.usage,
      duration: out.durationMs,
      ...(result.reason === "error" ? { error: result.error.message, errorType: result.error.type } : {}),
    });
    return result === out.agentResult ? out : { ...out, agentResult: result };
  };
  const all = messages;
  const invalid = validatePreSendCompatibility({
    messages: all,
    inputCapabilities: request.inputCapabilities,
    target: { ...copyProviderMetadata(provider), model, thinking: request.thinking },
  });
  if ((invalid || signal?.aborted) && options.engineRun?.mode !== "resume") {
    const usage = { inputTokens: 0, outputTokens: 0 };
    const agentResult: AgentResult = signal?.aborted
      ? { reason: "aborted", abortReason: getAbortReason(signal) ?? undefined, usage }
      : { reason: "error", error: invalid!, usage };
    await options.inputPort?.close();
    return finish({
      agentResult,
      newMessages: [],
      durationMs: Date.now() - started,
      runRecord: buildRunRecord({
        userMessage: input,
        newMessages: [],
        agentResult,
        source: options.source,
        timestamp: options.assignmentIssuedAt,
        advancement: options.advancement,
      }),
    });
  }
  const target = {
    ...modelTarget(provider, model, request.contextWindow),
    ...(request.inputCapabilities?.images && { supportedModalities: ["image"] as const }),
  };
  const opening = openingMessages(all, target, request.exemptTaskIndex);
  const root = options.engineRun?.binding.runId ?? randomUUID();
  const delivery = await bindDelivery(journal, options.engineRun);
  const { tools, ...actions } = bindTools(
    request,
    ports.tools,
    root,
    delivery,
    journal,
  );
  const primary = ports.model(observingProvider(request), {
    ...(bus && { beforeSend: beforeSend(request) }),
    thinking: request.thinking,
    project: request.prepareModelRequest
      ? (input, summary) => request.prepareModelRequest!(request.project?.(input, summary) ?? input)
      : request.project,
  });
  const task = request.task;
  const delegated = task && ports.model(observingProvider(request, true), {
    beforeSend: beforeSend(request, true),
    thinking: request.thinking,
    project: (input) => {
      const view = { ...input, systemPrompt: task.promptFor(input.tools ?? []) };
      return request.prepareModelRequest?.(view) ?? view;
    },
  });
  const modelPort: ModelPort = !task
    ? primary
    : {
        ...primary,
        async beforeStream(input) {
          if (input.runId === root) return primary.beforeStream?.(input);
          const child = task.enter(input.runId, input.tools.map(t => t.name));
          return runContextStorage.run(child, () => delegated!.beforeStream?.(input));
        },
        countInputTokensUpperBound(input) {
          const port = input.runId === root ? primary : delegated!;
          if (port.countInputTokensUpperBound) return port.countInputTokensUpperBound(input);
          if (requestContainsMediaParts(input.messages)) return;
          return computeFrozenRequestUpperBoundTokens({
            ...input, fullProjectedMessages: input.messages,
            systemPrompt: input.runId === root ? input.systemPrompt : task.promptFor(input.tools),
          });
        },
        stream(input) {
          if (input.runId === root) return primary.stream(input);
          const child = task.enter(input.runId, input.tools.map(t => t.name));
          const source = runContextStorage.run(child, () =>
            delegated!.stream({ ...input, systemPrompt: task.promptFor(input.tools) })[Symbol.asyncIterator]());
          return (async function* () {
            try {
              for (;;) {
                const frame = await runContextStorage.run(child, () => source.next());
                if (frame.done) return;
                yield frame.value;
              }
            } finally {
              await runContextStorage.run(child, () => source.return?.());
            }
          })();
        },
      };
  const run = executeBoundRun({
    ...actions,
    input,
    root,
    delivery,
    eventBus: bus,
    observe: async (event, handle, duration) => {
      if (task && event.type === "subrun_spawned") return observeTask(task, event, handle);
      if (event.type !== "tool_settled" || event.settlement.nested) return;
      const item = event.settlement;
      if (task && item.toolName === taskName) {
        await observeTask(task, event, handle, actions.presentation(item.callKey)?.presentation);
      }
      const text = item.content.map((p) => (p.type === "text" ? p.text : "")).join("");
      await bus?.emit("tool:execution_observed", {
        id: digest(item.callKey),
        name: item.toolName,
        duration,
        resultSize: text.length,
        ...(item.isError && { error: text }),
        result:
          item.status === "uncertain"
            ? "unknown"
            : item.status === "denied"
              ? "refused"
              : item.status === "cancelled"
                ? "cancelled"
                : item.isError
                  ? "failure"
                  : "success",
      });
    },
    options,
    modelPort,
    create: ports.createEngine,
    journal,
    spillPort: journal ? ports.spillPort : undefined,
    lockCoordinator: ports.locks,
    spec: {
      input: opening.parts,
      initialHistoryItems: opening.history,
      target,
      tools,

      systemPrompt: request.systemPrompt(),
      maxOutputTokens: request.maxOutputTokens,
      limits: {
        maxSteps: request.maxTurns ?? 100,
        ...(request.maxTokens !== undefined && { softMaxTotalTokens: request.maxTokens }),
        ...(request.attention !== undefined && { softMaxInputTokensPerAttempt: request.attention }),
        ...(request.maxRetries !== undefined && { maxModelRetriesPerStep: request.maxRetries }),
        modelIdleTimeoutMs: watchdog.idleTimeoutMs,
        ...(request.deadlineMs === undefined ? {} : { deadlineMs: request.deadlineMs }),
      },
      contextTransform: windowStrategy(request, delivery, opening.history.length),
      exposeRawReasoningProgress: true,
      modelIdleWarnThresholdRatio: watchdog.warnThresholdRatio,
    },
    observeInput: async (additions) => {
      request.onInput?.(additions);
      await bus?.emit("agent:input_received", {
        inputs: additions.map((message) => ({
          text: extractText(message).slice(0, 500),
          ...(message.inputIdentity && { identity: message.inputIdentity }),
        })),
      });
    },
  });
  signal?.addEventListener("abort", stopped, { once: true });
  try {
    for (;;) {
      const next = await run.next();
      if (next.done) return await finish(next.value);
      const event = next.value;
      if (event.type === "turn_complete") turns = event.turnCount;
      if (event.type === "tool_start")
        await bus?.emit("tool:call_start", { id: event.id, name: event.name, input: event.input });
      if (event.type === "tool_end") {
        const { id, name, duration, result } = event;
        const resultSize = result.content.length;
        await bus?.emit("tool:call_end", { id, name, duration, success: !result.isError, resultSize });
      }
      if (envelope.observation.onEvent)
        await envelope.observation.onEvent(projectAgentYieldToKernelRunEvent(event));
    }
  } catch (err) {
    await run.throw(err);
    throw err;
  } finally {
    signal?.removeEventListener("abort", stopped);
  }
}
