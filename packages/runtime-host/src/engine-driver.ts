import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  acquireCrossProcessFileLock,
  createAgentEngine,
  outstandingModelCharges,
  RunTreeCoordinator,
  type CreateAgentEngineOptions,
  type EngineControlSurface,
  type FactEvent,
  type EngineRunSpec,
  type ApprovalTicketSpec,
  type FileTransactionalJournal,
  type JournalRunSnapshot,
  type PolicyGate,
  type DurableParkedApprovalRecord,
  type ModelPort,
  type RunHandle,
} from "@zhixing-ai/agent-engine/durable";
import type { AssignmentEngineAuthority, AssignmentEngineBinding } from "@zhixing-ai/core/contracts";
import type { RunTurnOptions } from "@zhixing-ai/owner-kernel/types";
import { isToolOutputRef, modelConsumption, toTokenUsage, type AgentYield, type Message, type RunResult, type ToolResult } from "@zhixing-ai/core/types";
import {
  assignmentBudget,
  conversationModelPort,
  conversationPolicy,
  proposalWindow,
  retryFeedback,
  projectTerminal,
} from "./engine-session.js";
import {
  assistantMessage,
  digest,
  exclusiveSelection,
  settlementBlock,
} from "./engine-transcript.js";

import { bindDelivery } from "./delivery.js";
import { bindInput, closeInput } from "./engine-input.js";

type Approve = (
  engine: EngineControlSurface,
  runId: string,
  ticket: ApprovalTicketSpec,
  record?: DurableParkedApprovalRecord,
  signal?: AbortSignal,
) => Promise<void>;

export interface BoundExecution {
  readonly modelPort: ModelPort;
  readonly spec: EngineRunSpec;
  readonly policy: PolicyGate;
  readonly controls: import("./engine-session.js").ControlTests;
  readonly delivery: import("./delivery.js").Delivery;
  readonly root: string;
  readonly eventBus?: import("@zhixing-ai/orchestrator/runtime").RuntimeInvocation["eventBus"];
  readonly observe?: (event: FactEvent, handle: RunHandle, duration: number) => Promise<void>;
  readonly options: RunTurnOptions;
  readonly input: Message;
  readonly journal?: FileTransactionalJournal;
  readonly lockCoordinator?: CreateAgentEngineOptions["lockCoordinator"];
  readonly spillPort?: CreateAgentEngineOptions["spillPort"];
  readonly create?: (options: CreateAgentEngineOptions) => EngineControlSurface;
  readonly approve: Approve;
  readonly observeInput?: (messages: readonly Message[]) => void | Promise<void>;
  readonly presentation?: (
    key: string,
  ) => Pick<ToolResult, "presentation" | "committedToUser"> | undefined;
}

async function snapshotOf(
  journal: FileTransactionalJournal,
  binding: AssignmentEngineBinding,
  checkpoint = false,
) {
  if (binding.authorityId !== digest(journal.authorityId)) return;
  const state = await journal.snapshot(binding.runId, { checkpoint });
  return state?.openInputId === binding.inputDigest && !state.openingPending ? state : undefined;
}

async function acquireAssignment(journal: FileTransactionalJournal, binding: AssignmentEngineBinding) {
  const dir = join(journal.rootDir, "assignments");
  await mkdir(dir, { recursive: true });
  return acquireCrossProcessFileLock(join(dir, digest(binding.runId)), {
    lockAcquireTimeoutMs: 100,
  });
}

const activeRuns = new WeakMap<FileTransactionalJournal, Set<string>>();
function controlEngine(journal: FileTransactionalJournal, readEffectReceipt?: CreateAgentEngineOptions["readEffectReceipt"]) {
  return createAgentEngine({
    journal, readEffectReceipt, autoResumeParked: false,
    modelPort: {
      canContinue: () => false,
      stream() { throw Error("控制操作不会启动模型"); },
    },
  });
}

async function settleCharges(
  journal: FileTransactionalJournal, state: JournalRunSnapshot, engine: () => EngineControlSurface,
  payer?: () => Pick<RunTurnOptions, "assignmentId" | "modelCallResourceMeter"> |
    Promise<Pick<RunTurnOptions, "assignmentId" | "modelCallResourceMeter">>,
) {
  if (!state.terminal) throw new Error("Cannot finalize usage on a live assignment");
  if ((await outstandingModelCharges(journal, state).next()).done) return;
  const options = await payer?.();
  if (!options?.assignmentId || !options.modelCallResourceMeter) throw new Error("Unresolved assignment payment");
  await engine().resume(state.runId, { governance: { budgetLease: assignmentBudget(options) } });
}

export function executionAuthority(journal: FileTransactionalJournal, spill?: BoundExecution["spillPort"],
  readEffectReceipt?: CreateAgentEngineOptions["readEffectReceipt"]): AssignmentEngineAuthority {
  let controller: EngineControlSurface | undefined;
  const controls = () => controller ??= controlEngine(journal, readEffectReceipt);
  return {
    id: digest(journal.authorityId),
    async unpaidAttempts(binding) {
      const snapshot = await snapshotOf(journal, binding);
      if (!snapshot) return [];
      const ids: string[] = [];
      for await (const { pending } of outstandingModelCharges(journal, snapshot)) {
        for (const hold of pending) {
          const bill = hold.paymentBasis;
          if (hold.undelivered || modelConsumption(bill?.usage, bill?.reservedTokens ?? hold.reservedTokens))
            ids.push(hold.attemptId);
        }
      }
      return ids;
    },
    async cancelAndCheck(binding, payer) {
      let snapshot = await snapshotOf(journal, binding);
      if (!snapshot) return false;
      if (!snapshot.terminal && !snapshot.cancelAccepted) {
        await controls().submit(binding.runId, "owner-cancel", { type: "cancel" });
        snapshot = await snapshotOf(journal, binding);
      }
      if (snapshot?.cancelAccepted && !snapshot.terminal && !activeRuns.get(journal)?.has(binding.runId)) {
        // Reclaim the original assignment only after its driver has left. A live
        // driver owns the cancellation it has already been sent.
        const lock = await acquireAssignment(journal, binding).catch(() => undefined);
        if (!lock) return false;
        // A late completion retains its exclusive driver lease. Only the owner's
        // wait is bounded here. A later query can read the original receipt.
        const close = (async () => {
          try {
            const state = await snapshotOf(journal, binding);
            if (!state?.cancelAccepted || state.terminal) return state;
            const handle = await controls().resume(binding.runId, {
              reconnect: { inputId: binding.inputDigest, cancelOnly: true },
            });
            await handle.waitForTerminal();
            return await snapshotOf(journal, binding);
          } finally { await lock.release(); }
        })();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          snapshot = await Promise.race([close, new Promise<undefined>(resolve => {
            timer = setTimeout(() => resolve(undefined), 2000);
          })]);
        } finally { clearTimeout(timer); }
      }
      if (snapshot?.terminal) await settleCharges(journal, snapshot, controls, payer);
      return !!snapshot?.terminal && snapshot.terminal.status !== "uncertain";
    },
    async readToolOutput(binding, { ref, offset, limit }) {
      if (!spill || !isToolOutputRef(ref) || !Number.isSafeInteger(offset) || offset < 0 ||
          offset >= ref.totalBytes || !Number.isSafeInteger(limit) || limit < 1 || limit > 64 * 1024)
        throw RangeError("原件引用或读取范围无效");
      const state = await snapshotOf(journal, binding);
      const item = state?.terminal?.settlements.find(i => i.callKey === ref.callKey);
      if (!state || state.cancelAccepted || state.allToolsRevoked || item?.kind !== "tool_settlement" ||
          item.nested || state.revokedTools?.includes(item.toolName) || !item.spillRef ||
          item.spillRef.sha256 !== ref.sha256 || item.spillRef.totalBytes !== ref.totalBytes ||
          item.spillRef.inlineBytes !== ref.inlineBytes)
        throw Error("缺少已授权的原始结算");
      const size = Math.min(limit, ref.totalBytes - offset);
      const page = await spill.readPage(item.spillRef.spillId, offset, size);
      if (page.byteLength !== size) throw Error("原件已失效或不完整");
      return page;
    },
    async verifyWriterStop(binding, openFactDigest) {
      if (!/^sha256:[a-f0-9]{64}$/u.test(openFactDigest)) throw Error("缺少未决事实摘要");
      const snapshot = await snapshotOf(journal, binding, true);
      const terminal = snapshot?.terminal;
      if (terminal?.status !== "uncertain" || !terminal.unconfirmedEffects.length || !snapshot?.checkpoint)
        throw Error("此指派没有可核实的已封存写入");
      const writers = await RunTreeCoordinator.locateUnconfirmedWriters(journal, snapshot);
      const proofs = [...writers].flatMap(([callKey, { runId, intent }]) => {
        return [intent.priorWriter, intent].flatMap((writer) => {
          if (!writer) return [];
          if (!writer.dispatchPermit && writer.dispatchVersion === undefined)
            throw Error("缺少写者派发凭据");
          return [
            {
              runId, callKey,
              ...(writer.jobId && { jobId: writer.jobId }),
              ...(writer.dispatchPermit
                ? { dispatchPermit: writer.dispatchPermit }
                : { dispatchVersion: writer.dispatchVersion }),
            },
          ];
        });
      });
      for (const { runId, ...proof } of proofs) {
        if (await journal.isWriterVerifiedTerminated(runId, proof.callKey)) continue;
        const key = digest(JSON.stringify([openFactDigest, proof]));
        const receipt = await controls().submit(runId, "confirmed-stop:" + key, {
          type: "writer_termination_proof",
          ...proof,
          evidence: "Owner verified final write exclusion: " + openFactDigest,
        });
        if (receipt.status !== "consumed") throw Error("写者终止凭据未被采纳");
      }
      for (const [key, { runId }] of writers)
        if (!(await journal.isWriterVerifiedTerminated(runId, key)))
          throw Error("尚未证实全部旧写入已停止");
    },
    async inspect(binding) {
      if (activeRuns.get(journal)?.has(binding.runId)) return "active";
      const state = await snapshotOf(journal, binding);
      if (!state) return "missing";
      if (state.terminal?.status === "uncertain")
        return { status: "uncertain" as const, terminalSeq: state.terminal.terminalSeq };
      return state.terminal ? "terminal" : "recoverable";
    },
  };
}

/** Return the already sealed result without opening the run or publishing new events. */
export async function deliverTerminal(
  journal: FileTransactionalJournal,
  options: RunTurnOptions,
  input: Message,
): Promise<RunResult> {
  const assignment = options.engineRun;
  if (assignment?.mode !== "deliver" || !options.assignmentId || !options.assignmentIssuedAt)
    throw Error("缺少已封存指派的身份");
  const prior = await snapshotOf(journal, assignment.binding);
  if (!prior?.terminal) throw Error("已封存指派缺少原运行终态");
  await settleCharges(journal, prior, () => controlEngine(journal), () => options);
  const delivery = await bindDelivery(journal, assignment);
  await closeInput(options.inputPort, prior);
  return delivery.finish(prior, projectTerminal(prior, input, options));
}

/** The executor binding is only an address. Keep one writer from inspection through publication. */
export async function* executeBoundRun(run: BoundExecution): AsyncGenerator<AgentYield, RunResult> {
  const { options, journal } = run;
  const assignment = options.engineRun;
  if (!assignment) {
    if (journal) throw new Error("Missing durable execution identity");
    return yield* drive(run, run.root);
  }
  const { binding, mode } = assignment;
  if (
    !journal ||
    binding.authorityId !== digest(journal.authorityId) ||
    !options.assignmentId ||
    !options.assignmentIssuedAt ||
    !options.authorizeToolExecution ||
    !options.modelCallResourceMeter
  ) {
    throw new Error("Missing or conflicting durable execution identity");
  }
  const lock = await acquireAssignment(journal, binding);
  const active = activeRuns.get(journal) ?? new Set<string>();
  activeRuns.set(journal, active);
  active.add(binding.runId);
  try {
    const prior = await snapshotOf(journal, binding);
    if (mode === "deliver" || prior?.terminal || (mode === "resume" ? !prior : !!prior))
      throw new Error("Missing or conflicting engine recovery record");
    return yield* drive(run, binding.runId, prior);
  } finally {
    active.delete(binding.runId);
    await lock.release();
  }
}

type Settlement = Extract<FactEvent, { type: "tool_settled" }>["settlement"];

function endEvent(run: BoundExecution, settlement: Settlement, duration: number, selected?: string): AgentYield {
  const { content, isError, disposition } = settlementBlock(settlement, selected);
  const id = digest(settlement.callKey);
  const view = run.presentation?.(settlement.callKey);
  const presentation = view?.presentation;
  return {
    type: "tool_end", id, name: settlement.toolName, duration,
    result: {
      content,
      ...(isError ? { isError } : {}),
      ...view,
      ...(presentation && "toolCallId" in presentation && { presentation: { ...presentation, toolCallId: id } }),
      ...(disposition && { presentation: { ...disposition, toolCallId: id } }),
    },
  };
}

/** Canonical items have already been paired in source order by the engine. This cursor is UI only. */
function* committedEvents(
  state: JournalRunSnapshot,
  cursor: { index: number; reply: number; turns: number; progress: Map<string, number | null> },
  run: BoundExecution,
  throughAttempt?: string,
): Generator<AgentYield> {
  if (cursor.index === 0) {
    const start = state.items.findIndex(
      (item) => item.kind === "user_input" && item.commandId === state.openInputId,
    );
    if (start < 0) return;
    cursor.index = start + 1;
  }
  for (; cursor.index < state.items.length; cursor.index++) {
    const item = state.items[cursor.index]!;
    if (item.kind === "assistant_turn") {
      yield { type: "assistant_message", reply: cursor.reply++, message: assistantMessage(item) };
      for (const block of item.blocks)
        if (block.type === "tool_call" && !cursor.progress.has(block.callKey)) {
          yield {
            type: "tool_start",
            id: digest(block.callKey),
            name: block.name,
            input: { ...block.args },
          };
        }
      const selected = exclusiveSelection(
        state.items,
        cursor.index + 1,
        run.options.turnContext?.turnOrigin?.enabledControls,
      );
      while (state.items[cursor.index + 1]?.kind === "tool_settlement") {
        const settlement = state.items[++cursor.index]!;
        if (settlement.kind !== "tool_settlement" || settlement.nested) continue;
        if (cursor.progress.get(settlement.callKey) !== null)
          yield endEvent(run, settlement, 0, selected);
        cursor.progress.delete(settlement.callKey);
      }
      if (item.stopReason === "tool_use")
        yield {
          type: "turn_complete",
          turnCount: ++cursor.turns,
          usage: item.usage ? toTokenUsage(item.usage) : { inputTokens: 0, outputTokens: 0 },
        };
      if (item.attemptId === throughAttempt) {
        cursor.index++;
        return;
      }
    }
  }
}

async function* drive(
  run: BoundExecution,
  runId: string,
  prior?: JournalRunSnapshot,
): AsyncGenerator<AgentYield, RunResult> {
  const { options, journal, spec } = run;
  const start = Date.now();
  const signal = options.abortSignal;
  const window = proposalWindow(runId, options, run.controls);
  const governance = {
    ...spec.governance,
    policyGate: conversationPolicy(
      run.policy,
      options,
      journal ? digest(journal.authorityId) : runId,
      window,
    ),
    ...(options.modelCallResourceMeter
      ? { budgetLease: assignmentBudget(options) }
      : {}),
  };
  let handle: RunHandle | undefined;
  const { modelPort, contextTransform, finishInput } = bindInput(
    options.inputPort,
    runId,
    conversationModelPort(run.modelPort, options, window),
    spec.contextTransform,
    () => engine,
    async () => handle?.getSnapshot(),
    spec.limits?.maxSteps ?? 100,
    run.observeInput,
  );
  const engine: EngineControlSurface = (run.create ?? createAgentEngine)({
    modelPort,
    journal,
    spillPort: run.spillPort,
    lockCoordinator: run.lockCoordinator,
    defaultTools: spec.tools,
    defaultGovernance: governance,
    autoResumeParked: false,
  });
  const cancel = () => {
    void engine.submit(runId, "owner-cancel", { type: "cancel" }).catch(() => {});
  };
  const resume = () =>
    engine.resume(runId, {
      ...(options.engineRun && { reconnect: { inputId: options.engineRun.binding.inputDigest } }),
      tools: spec.tools,
      governance,
      limits: spec.limits,
      modelIdleWarnThresholdRatio: spec.modelIdleWarnThresholdRatio,
      toolVisibilityStrategy: spec.toolVisibilityStrategy,
      contextTransform,
    });
  signal?.addEventListener("abort", cancel, { once: true });
  let complete = false;
  let prompts: Map<string, Promise<void>> | undefined;
  let promptScope: AbortController | undefined;
  const closePrompts = async () => {
    if (!prompts?.size) return;
    promptScope?.abort();
    await Promise.all(prompts.values());
  };
  try {
    if (prior && signal?.aborted) await engine.submit(runId, "owner-cancel", { type: "cancel" });
    handle = prior
      ? await resume()
      : await engine.open(
          runId,
          { ...spec, contextTransform, governance },
          options.engineRun?.binding.inputDigest ?? runId,
        );
    if (signal?.aborted) cancel();
    // One notification cursor for the unpaired turn. A slow reader may see a
    // newer snapshot, but must not publish progress for a later attempt.
    const progress = new Map<string, number | null>();
    for (const event of prior?.facts ?? []) {
      if (event.type === "turn_committed") progress.clear();
      if (event.type === "tool_dispatched" && !event.nested && event.args)
        progress.set(event.callKey, event.atMs ?? 0);
      if (event.type === "tool_settled" && !event.settlement.nested && progress.has(event.settlement.callKey))
        progress.set(event.settlement.callKey, null);
    }
    // Positions are relative to assistant messages in this run only. Inputs,
    // retries and tool-only turn_complete counters are not reply identities.
    let reply = 0;
    if (prior) {
      const start = prior.items.findIndex(item => item.kind === "user_input" && item.commandId === prior.openInputId);
      for (let i = start + 1; i < prior.items.length; i++) if (prior.items[i]!.kind === "assistant_turn") reply++;
    }
    const cursor = { index: prior?.items.length ?? 0, reply, turns: 0, progress };
    const retries = retryFeedback(run.eventBus, prior?.facts);
    let thinking = false;
    const events = engine.observe(handle, prior?.facts.length)[Symbol.asyncIterator]();
    // A pending prompt must not delay a sibling's completed event. The broker owns presentation order.
    let interrupted: { error: unknown } | undefined;
    const checkInteraction = () => { if (interrupted) throw interrupted.error; };
    for await (const { event } of { [Symbol.asyncIterator]: () => events }) {
      checkInteraction();
      if (event.channel === "progress" && event.progressGap) yield { type: "progress_gap" };
      if (event.type === "reasoning_delta" && !event.redacted) {
        if (!thinking) yield { type: "thinking_block_start" };
        thinking = true;
        yield { type: "thinking_delta", thinking: event.text };
        continue;
      }
      if (
        thinking &&
        (event.type === "text_delta" ||
          event.type === "turn_committed" ||
          event.type === "run_terminal" ||
          event.type === "tool_dispatched" ||
          event.type === "tool_settled")
      ) {
        thinking = false;
        yield { type: "thinking_block_end" };
      }
      if (event.type === "text_delta") yield {
        type: "text_delta", text: event.text,
        ...(event.offset !== undefined && { reply: cursor.reply, offset: event.offset }),
      };
      if (event.type === "run_terminal") break;
      if (event.type === "model_idle_warning") {
        await run.eventBus?.emit("interrupt:warn", {
          kind: "idle-timeout-warn", timeoutMs: event.timeoutMs,
          elapsedMs: event.idleMs, chunksReceived: event.framesReceived,
        });
      }
      if (event.type === "budget_updated") await retries?.(event);
      if (event.type === "subrun_spawned") await run.observe?.(event, handle, 0);
      if (event.type === "tool_dispatched" && !event.nested && event.args
        && !progress.has(event.callKey)) {
        progress.set(event.callKey, event.atMs ?? 0);
        yield { type: "tool_start", id: digest(event.callKey), name: event.toolName, input: { ...event.args } };
      }
      if (event.type === "tool_settled" && !event.settlement.nested) {
        const item = event.settlement;
        const started = progress.get(item.callKey);
        const elapsed = started && event.atMs ? Math.max(0, event.atMs - started) : 0;
        await run.observe?.(event, handle, elapsed);
        // Calls refused before dispatch need the selected peer from the closed turn.
        if (started != null) {
          progress.set(item.callKey, null);
          yield endEvent(run, item, elapsed);
        }
      }
      if (event.type === "turn_committed") {
        const state = await handle.getSnapshot();
        if (state) yield* committedEvents(state, cursor, run, event.attemptId);
      }
      if (!journal && event.type === "approval_requested" && !signal?.aborted)
        await run.approve(engine, runId, event.ticket, event.record);
      if (journal && event.type === "run_parked" && event.reason === "awaiting_approval") {
        const state = await handle.getSnapshot();
        const record = state?.pendingApprovals?.find(item => item.ticket.requestId === event.requestIdOrJobId);
        if (!state?.parked || !record || prompts?.has(record.ticket.requestId)) continue;
        const respond = async (promptSignal = signal) => {
          if (!state.cancelAccepted && !signal?.aborted)
            await run.approve(engine, runId, record.ticket, record, promptSignal);
          if (!interrupted && !promptScope?.signal.aborted) await resume();
        };
        if (state.pendingApprovals?.length === 1 && !prompts?.size) {
          await respond();
        } else {
          prompts ??= new Map();
          promptScope ??= new AbortController();
          const active = signal ? AbortSignal.any([signal, promptScope.signal]) : promptScope.signal;
          const id = record.ticket.requestId;
          prompts.set(id, respond(active).catch(error => {
            if (active.aborted) return;
            interrupted ??= { error };
            void events.return?.().catch(() => undefined);
          }).finally(() => { prompts!.delete(id); }));
        }
      }
    }
    await closePrompts();
    checkInteraction();
    const state = await handle.getSnapshot();
    if (!state?.terminal) throw new Error("Engine completion is not yet available");
    if (journal) await settleCharges(journal, state, () => engine, () => options);
    await finishInput?.(state);
    complete = true;
    yield* committedEvents(state, cursor, run);
    const result = projectTerminal(state, run.input, options, spec.limits?.maxSteps, start);
    return run.delivery.finish(state, result);
  } finally {
    await closePrompts();
    signal?.removeEventListener("abort", cancel);
    if (handle && !complete && !journal) cancel();
    if (!journal && !complete) await options.inputPort?.close();
  }
}
