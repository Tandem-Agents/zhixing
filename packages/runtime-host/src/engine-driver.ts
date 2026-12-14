import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  acquireCrossProcessFileLock,
  createAgentEngine,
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
import { isToolOutputRef, type AgentYield, type Message, type RunResult, type ToolResult } from "@zhixing-ai/core/types";
import {
  assignmentBudget,
  conversationModelPort,
  conversationPolicy,
  proposalWindow,
  retryFeedback,
  projectTerminal,
} from "./engine-session.js";
import {
  asUsage,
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
    id: string,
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
export function executionAuthority(journal: FileTransactionalJournal, spill?: BoundExecution["spillPort"]): AssignmentEngineAuthority {
  let controller: EngineControlSurface | undefined;
  // Control-only handle, usable even when the original session no longer exists.
  const controls = () =>
    (controller ??= createAgentEngine({
      journal,
      autoResumeParked: false,
      modelPort: {
        canContinue: () => false,
        stream() {
          throw Error("控制操作不会启动模型");
        },
      },
    }));
  return {
    id: digest(journal.authorityId),
    async cancelAndCheck(binding) {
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
      const proofs = terminal.unconfirmedEffects.flatMap((effect) => {
        const { callKey } = effect;
        const intent = snapshot.checkpoint!.intentStates[callKey];
        if (
          !intent ||
          intent.effectIdempotencyKey !== effect.effectIdempotencyKey ||
          intent.toolName !== effect.toolName
        )
          throw Error("无法将未决效果关联到原派发");
        return [intent.priorWriter, intent].flatMap((writer) => {
          if (!writer) return [];
          if (!writer.dispatchPermit && writer.dispatchVersion === undefined)
            throw Error("缺少写者派发凭据");
          return [
            {
              callKey,
              ...(writer.jobId && { jobId: writer.jobId }),
              ...(writer.dispatchPermit
                ? { dispatchPermit: writer.dispatchPermit }
                : { dispatchVersion: writer.dispatchVersion }),
            },
          ];
        });
      });
      for (const proof of proofs) {
        if (await journal.isWriterVerifiedTerminated(binding.runId, proof.callKey)) continue;
        const key = digest(JSON.stringify([openFactDigest, proof]));
        const receipt = await controls().submit(binding.runId, "confirmed-stop:" + key, {
          type: "writer_termination_proof",
          ...proof,
          evidence: "Owner verified final write exclusion: " + openFactDigest,
        });
        if (receipt.status !== "consumed") throw Error("写者终止凭据未被采纳");
      }
      for (const effect of terminal.unconfirmedEffects)
        if (!(await journal.isWriterVerifiedTerminated(binding.runId, effect.callKey)))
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
  return {
    type: "tool_end", id: settlement.providerCallId, name: settlement.toolName, duration,
    result: {
      content,
      ...(isError ? { isError } : {}),
      ...run.presentation?.(settlement.callKey, settlement.providerCallId),
      ...(disposition && { presentation: { ...disposition, toolCallId: settlement.providerCallId } }),
    },
  };
}

/** Canonical items have already been paired in source order by the engine. This cursor is UI only. */
function* committedEvents(
  state: JournalRunSnapshot,
  cursor: { index: number; turns: number; progress: Map<string, number | null> },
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
      yield { type: "assistant_message", message: assistantMessage(item) };
      for (const block of item.blocks)
        if (block.type === "tool_call" && !cursor.progress.has(block.callKey)) {
          yield {
            type: "tool_start",
            id: block.providerCallId,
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
          usage: item.usage ? asUsage(item.usage) : { inputTokens: 0, outputTokens: 0 },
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
    ...(options.engineRun && options.modelCallResourceMeter && options.assignmentId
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
  const approve = async (state: JournalRunSnapshot) => {
    for (const record of state.pendingApprovals ?? []) {
      if (!signal?.aborted) await run.approve(engine, runId, record.ticket, record);
    }
  };
  signal?.addEventListener("abort", cancel, { once: true });
  let complete = false;
  try {
    if (prior?.parked && !prior.cancelAccepted) await approve(prior);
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
    const cursor = { index: prior?.items.length ?? 0, turns: 0, progress };
    const retries = retryFeedback(run.eventBus, prior?.facts);
    let thinking = false;
    for await (const { event } of engine.observe(handle, prior?.facts.length)) {
      if (event.type === "reasoning_delta" && !event.redacted) {
        if (!thinking) yield { type: "thinking_block_start" };
        thinking = true;
        yield { type: "thinking_delta", thinking: event.text };
        continue;
      }
      if (
        thinking &&
        (event.type === "text_delta" ||
          event.type === "run_terminal" ||
          event.type === "tool_dispatched" ||
          event.type === "tool_settled")
      ) {
        thinking = false;
        yield { type: "thinking_block_end" };
      }
      if (event.type === "text_delta") yield { type: "text_delta", text: event.text };
      if (event.type === "run_terminal") break;
      if (event.type === "model_idle_warning") {
        await run.eventBus?.emit("interrupt:warn", {
          kind: "idle-timeout-warn", timeoutMs: event.timeoutMs,
          elapsedMs: event.idleMs, chunksReceived: event.framesReceived,
        });
      }
      if (event.type === "budget_updated") await retries?.(event);
      if (event.type === "subrun_spawned") await run.observe?.(event, handle, 0);
      if (event.type === "tool_dispatched" && !event.nested && event.providerCallId && event.args
        && !progress.has(event.callKey)) {
        progress.set(event.callKey, event.atMs ?? 0);
        yield { type: "tool_start", id: event.providerCallId, name: event.toolName, input: { ...event.args } };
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
        if (state?.parked && state.pendingApprovals?.length) {
          if (!state.cancelAccepted) await approve(state);
          await resume();
        }
      }
    }
    const state = await handle.getSnapshot();
    if (!state?.terminal) throw new Error("Engine completion is not yet available");
    await finishInput?.(state);
    complete = true;
    yield* committedEvents(state, cursor, run);
    const result = projectTerminal(state, run.input, options, spec.limits?.maxSteps, start);
    return run.delivery.finish(state, result);
  } finally {
    signal?.removeEventListener("abort", cancel);
    if (handle && !complete && !journal) cancel();
    if (!journal && !complete) await options.inputPort?.close();
  }
}
