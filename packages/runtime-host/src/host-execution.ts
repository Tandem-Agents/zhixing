import { randomUUID } from "node:crypto";
import {
  computeCompactionBasePrefixDigest,
  computeModelOriginKey,
  sliceFromLatestAdoptedCompaction,
  type CanonicalItem,
  type ContextTransformContext,
  type ContextTransformPort,
  type CreateAgentEngineOptions,
  type EngineControlSurface,
  type FileTransactionalJournal,
  type ModelPort,
  computeFrozenRequestUpperBoundTokens,
} from "@zhixing-ai/agent-engine/durable";
import {
  buildRunRecord,
  copyProviderMetadata,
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
import { bindTools, type ToolAdapter } from "./host-tools.js";
import { observeTask, taskName } from "./foreground.js";
import { executeBoundRun, executionAuthority, deliverTerminal } from "./engine-driver.js";
import { openingMessages, modelTarget, runMessages } from "./engine-transcript.js";

export interface ExecutionPorts {
  readonly model: (
    provider: LLMProvider,
    options: { thinking?: ThinkingConfig; project?: RuntimeInvocation["project"] },
  ) => ModelPort;
  readonly tools: ToolAdapter;
  readonly journal?: FileTransactionalJournal;
  readonly spillPort?: CreateAgentEngineOptions["spillPort"];
  readonly locks?: CreateAgentEngineOptions["lockCoordinator"];
  readonly createEngine?: (options: CreateAgentEngineOptions) => EngineControlSurface;
}

export function createRuntimeExecution(ports: ExecutionPorts): RuntimeExecution {
  const { journal } = ports;
  return {
    ...(journal && {
      authority: executionAuthority(journal, ports.spillPort),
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

function observingProvider(request: RuntimeInvocation, child = false): LLMProvider {
  const { provider } = request;
  return {
    id: provider.id,
    models: provider.models,
    ...copyProviderMetadata(provider),
    async *chat(input) {
      const current = input;
      const bus = child ? runContextStorage.getStore()?.bus : request.eventBus;
      const started = Date.now();
      await bus?.emit("llm:request_start", {
        model: current.model,
        messageCount: current.messages.length,
        messages: current.messages,
        systemPrompt: current.systemPrompt,
        hasTools: !!current.tools?.length,
        tools: current.tools ?? [],
      });
      let reported = false;
      try {
        for await (const event of provider.chat(current)) {
          await bus?.emit("llm:stream_event", event);
          if (event.type === "message_end") {
            if (!child && event.usageAuthoritative !== false) request.onUsage?.(event.usage);
            reported = true;
            await bus?.emit("llm:request_end", {
              model: current.model,
              duration: Date.now() - started,
              usage: event.usage,
              usageReported: event.usageAuthoritative !== false,
              stopReason: event.stopReason,
            });
          }
          yield event;
        }
      } finally {
        if (!reported)
          await bus?.emit("llm:request_end", {
            model: current.model,
            duration: Date.now() - started,
            usage: { inputTokens: 0, outputTokens: 0 },
            usageReported: false,
            stopReason: "end_turn",
          });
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
  const prepare = async (ctx: ContextTransformContext) => {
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
    const result = await request.prepareWindow!(messages, ctx.step - 1, prior);
    if (!result) return;
    const end = ends[result.lastRemoved - (prior ? 2 : 0)];
    if (end === undefined || (checkpoint && end < checkpoint.cutBeforeSeq)) return;
    const cutBeforeSeq = end + 1;
    const basePrefixDigest = computeCompactionBasePrefixDigest(ctx.items, cutBeforeSeq);
    await delivery.window(basePrefixDigest, result.compact, checkpoint);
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
    async beforeModelStep(ctx) {
      const compactionCandidate = await prepare(ctx);
      return { compactionCandidate };
    },
    onContextOverflow: prepare,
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
    thinking: request.thinking,
    project: request.prepareModelRequest
      ? (input, summary) => request.prepareModelRequest!(request.project?.(input, summary) ?? input)
      : request.project,
  });
  const task = request.task;
  const delegated = task && ports.model(observingProvider(request, true), {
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
        countInputTokensUpperBound(input) {
          const port = input.runId === root ? primary : delegated!;
          if (port.countInputTokensUpperBound) return port.countInputTokensUpperBound(input);
          return computeFrozenRequestUpperBoundTokens({
            ...input, fullProjectedMessages: input.messages,
            systemPrompt: input.runId === root ? input.systemPrompt : task.promptFor(input.tools),
          });
        },
        async *stream(input) {
          if (input.runId === root) {
            yield* primary.stream(input);
            return;
          }
          const names = input.tools.map((t) => t.name);
          const child = task.enter(input.runId, names);
          const source = delegated!
            .stream({ ...input, systemPrompt: task.promptFor(input.tools) })
            [Symbol.asyncIterator]();
          try {
            for (;;) {
              const frame = await runContextStorage.run(child, () => source.next());
              if (frame.done) return;
              yield frame.value;
            }
          } finally {
            await source.return?.();
          }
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
        await observeTask(task, event, handle, actions.presentation(item.callKey, item.providerCallId)?.presentation);
      }
      const text = item.content.map((p) => (p.type === "text" ? p.text : "")).join("");
      await bus?.emit("tool:execution_observed", {
        id: item.providerCallId,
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
