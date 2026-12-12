import {
  CommandAlreadyAdmittedExternallyError,
  type RunCommitChannel,
} from "./commit-channel.js";
import {
  type CanonicalItem,
  type CommandReceipt,
  type FactEvent,
  type InputPart,
  IdempotencyConflictError,
  type JournalRecord,
  type JournalRunSnapshot,
  type ModelPort,
  type UnconsumedInputRecord,
  type EngineCommand,
} from "./contracts.js";
import { raceBoolWithAbort, waitBoundedHandoffs } from "./stream-consumer.js";

export interface QueuedInput {
  readonly commandId: string;
  readonly seq: number;
  readonly kind: "append_input" | "steer";
  readonly parts: readonly InputPart[];
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly digest?: string;
  /** The authoritative receiver had already entered this request at admission. */
  readonly activeAttemptId?: string;
  pendingInFlightAttemptId?: string;
}

export interface AttemptHandoffTracker {
  readonly attemptId: string;
  readonly step: number;
  readonly windowAbort: AbortController;
  failedOrAborted: boolean;
  preemptedBy?: string;
  windowClosed: boolean;
  hadInFlightSteerAttempt: boolean;
  unconfirmedSteerCount: number;
  unconfirmedSteerHandoff: boolean;
  readonly pendingHandoffs: Set<Promise<void>>;
}

export interface NativeSteerPlan {
  readonly tracker: AttemptHandoffTracker;
  readonly targetAttemptId: string;
  readonly targetStep: number;
  readonly targetAttemptSignal: AbortSignal | undefined;
  readonly queuedEntry: QueuedInput;
  readonly acceptedSeq: number;
  readonly commandId: string;
  readonly digest: string;
  readonly initialReceipt: CommandReceipt;
}

/**
 * Compact engine-level command idempotency receipt store.
 * Preserved across closed-run eviction so `submit()` idempotency (§4.2 1.2) is never lost.
 */
export class CommandReceiptStore {
  private readonly byRun = new Map<
    string,
    Map<string, { readonly digest: string; receipt: CommandReceipt }>
  >();

  get(
    runId: string,
    commandId: string,
  ): { readonly digest: string; receipt: CommandReceipt } | undefined {
    return this.byRun.get(runId)?.get(commandId);
  }

  set(runId: string, commandId: string, digest: string, receipt: CommandReceipt): void {
    let table = this.byRun.get(runId);
    if (!table) {
      table = new Map();
      this.byRun.set(runId, table);
    }
    table.set(commandId, { digest, receipt });
  }

  markConsumed(
    runId: string,
    commandId: string,
    meta?: {
      readonly seenAtStep?: number;
      readonly deliveryMode?: "step_replay" | "native_in_flight" | "append";
    },
  ): void {
    const existing = this.byRun.get(runId)?.get(commandId);
    if (existing && existing.receipt.status === "accepted_in_run") {
      existing.receipt = {
        ...existing.receipt,
        status: "consumed",
        ...(meta?.seenAtStep !== undefined ? { seenAtStep: meta.seenAtStep } : {}),
        ...(meta?.deliveryMode !== undefined ? { deliveryMode: meta.deliveryMode } : {}),
      };
    }
  }

  markSealedUnconsumed(
    runId: string,
    unconsumedInputs: readonly UnconsumedInputRecord[],
    terminalSeq: number,
  ): void {
    const table = this.byRun.get(runId);
    if (!table) return;
    for (const u of unconsumedInputs) {
      const existing = table.get(u.commandId);
      if (existing) {
        existing.receipt = {
          runId,
          commandId: u.commandId,
          status: "sealed_unconsumed",
          acceptedSeq: u.seq,
          terminalSeq,
        };
      }
    }
  }

  deleteRun(runId: string): void {
    this.byRun.delete(runId);
  }
}

export function assertInputCapacity(runId: string, used: number, limit: number): void {
  if (used >= limit) throw new Error(`Input queue capacity (${limit}) exceeded for run "${runId}".`);
}

export function readQueuedInput(
  fact: Extract<FactEvent, { type: "input_accepted" }>,
  entry: { readonly commandId?: string; readonly payload: Readonly<Record<string, unknown>> } | undefined,
  admission?: JournalRunSnapshot["modelAdmission"],
): QueuedInput {
  const { commandId, seq, kind } = fact;
  const payload = entry?.payload;
  if (!entry || !payload || (entry.commandId !== undefined && entry.commandId !== commandId) ||
      (payload.notificationKind !== undefined && payload.notificationKind !== "queued_input") ||
      (payload.kind !== undefined && payload.kind !== kind) || !Array.isArray(payload.parts))
    throw new Error(`Missing or mismatched queued input for "${commandId}".`);
  return {
    commandId, seq, kind, parts: payload.parts as readonly InputPart[],
    activeAttemptId: admission
      ? fact.version > admission.throughVersion ? admission.attemptId : undefined
      : typeof payload.activeAttemptId === "string" ? payload.activeAttemptId : undefined,
    ...(typeof payload.digest === "string" ? { digest: payload.digest } : {}),
    ...(payload.metadata && typeof payload.metadata === "object"
      ? { metadata: payload.metadata as Readonly<Record<string, unknown>> } : {}),
  };
}

export function inputAdmission(
  runId: string, commandId: string, digest: string,
  command: Extract<EngineCommand, { type: "steer" | "append_input" }>,
  seq: number, version: number, recordPending: boolean,
) {
  const fact: FactEvent = {
    channel: "fact", runId, seq, version, type: "input_accepted", commandId, kind: command.type,
  };
  const receipt: CommandReceipt = { runId, commandId, status: "accepted_in_run", acceptedSeq: seq };
  const entries: JournalRecord["entry"][] = [{ kind: "fact", event: fact }];
  if (recordPending) entries.push({
    kind: "buffered_notification", requestId: commandId, slot: { kind: "input", commandId }, commandId,
    payload: {
      notificationKind: "queued_input", kind: command.type, parts: command.parts, digest,
      ...(command.metadata ? { metadata: command.metadata } : {}),
    },
  });
  entries.push({ kind: "command_receipt", commandId, digest, receipt });
  return { fact, receipt, entries };
}

/** Admission limits apply only to new commands. All committed inputs share the same delivery path. */
export class RunInboxCoordinator {
  private readonly inbox: QueuedInput[] = [];
  private readonly knownCommandIds = new Set<string>();
  private readonly attemptHandoffs = new Map<string, AttemptHandoffTracker>();
  private activeAttemptId?: string;
  private activeAttemptAbort?: AbortController;
  private forceFullReplayUntilDispatched = false;
  private allowAppendDrainOnNextStep = false;
  private stepAllowsTurnBoundaryAppend = false;
  private parkedAfterSeq?: number;

  constructor(
    readonly runId: string,
    private maxInputQueueSize: number,
    private readonly commitChannel: RunCommitChannel,
    private readonly receipts: CommandReceiptStore,
    private readonly withControlLock: <T>(fn: () => Promise<T>) => Promise<T>,
    private readonly onCanonicalItem: (item: CanonicalItem) => void,
    private readonly recordPendingInputs = false,
  ) {}

  narrowCapacity(limit: number): void {
    this.maxInputQueueSize = Math.min(this.maxInputQueueSize, limit);
  }

  restore(source: {
    readonly facts: readonly FactEvent[];
    readonly items: readonly CanonicalItem[];
    readonly unconsumedAcceptedInputs: readonly QueuedInput[];
    readonly modelAdmission?: JournalRunSnapshot["modelAdmission"];
    readonly interruptedAttemptId?: string;
    readonly retry?: import("./contracts.js").RetryCheckpoint;
  }): void {
    const last = source.items.findLast(item => item.kind === "assistant_turn" || item.kind === "user_input");
    const continuation = last?.kind === "assistant_turn" && last.blocks.some(block => block.type === "tool_call");
    for (const fact of source.facts) {
      if (fact.type === "run_parked" && fact.seq > (last?.seq ?? 0)) this.noteParked(fact.seq);
    }
    for (const entry of source.unconsumedAcceptedInputs) this.enqueueCommitted(entry);
    const first = source.unconsumedAcceptedInputs.find(entry => entry.kind === "append_input");
    if (!first || !source.retry) return;
    // Only the oldest unconsumed append can advance. Re-present a previously
    // staged input, or accept a new follow-up after a lost initial request.
    const staged = source.modelAdmission?.appendCommandId === first.commandId;
    const lost = first.activeAttemptId !== undefined && first.activeAttemptId === source.interruptedAttemptId;
    this.allowAppendDrainOnNextStep = staged || (lost && !continuation);
  }

  noteParked(seq: number): void {
    this.parkedAfterSeq ??= seq;
  }

  hasUnsealedPendingInputsLocked(sealedUnconsumed: readonly UnconsumedInputRecord[]): boolean {
    if (sealedUnconsumed.length === 0) {
      return this.inbox.length > 0;
    }
    const sealedIds = new Set(sealedUnconsumed.map((u) => u.commandId));
    return this.inbox.some((item) => !sealedIds.has(item.commandId));
  }

  enqueueCommitted(input: QueuedInput, supportsNativeSteer = false): NativeSteerPlan | undefined {
    if (this.knownCommandIds.has(input.commandId)) return;
    this.knownCommandIds.add(input.commandId);
    const initialReceipt: CommandReceipt = {
      runId: this.runId,
      commandId: input.commandId,
      status: "accepted_in_run",
      acceptedSeq: input.seq,
    };
    if (input.digest && !this.receipts.get(this.runId, input.commandId)) {
      this.receipts.set(this.runId, input.commandId, input.digest, initialReceipt);
    }

    const activeTracker =
      this.activeAttemptId !== undefined
        ? this.attemptHandoffs.get(this.activeAttemptId)
        : undefined;
    const canTryNativeSteer =
      input.kind === "steer" &&
      supportsNativeSteer &&
      this.activeAttemptId !== undefined &&
      activeTracker !== undefined &&
      !activeTracker.windowClosed &&
      this.activeAttemptAbort !== undefined &&
      !this.activeAttemptAbort.signal.aborted;

    const targetAttemptId = canTryNativeSteer ? this.activeAttemptId : undefined;
    const queuedEntry: QueuedInput = {
      commandId: input.commandId,
      seq: input.seq,
      kind: input.kind,
      parts: input.parts,
      ...(input.digest ? { digest: input.digest } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
      ...(targetAttemptId ? { pendingInFlightAttemptId: targetAttemptId } : {}),
    };
    const later = this.inbox.findIndex(queued => queued.seq > input.seq);
    if (later < 0) this.inbox.push(queuedEntry);
    else this.inbox.splice(later, 0, queuedEntry);

    if (targetAttemptId && activeTracker) {
      activeTracker.hadInFlightSteerAttempt = true;
      activeTracker.unconfirmedSteerCount += 1;
      return {
        tracker: activeTracker,
        targetAttemptId,
        targetStep: activeTracker.step,
        targetAttemptSignal: this.activeAttemptAbort?.signal,
        queuedEntry,
        acceptedSeq: input.seq,
        commandId: input.commandId,
        digest: input.digest ?? "",
        initialReceipt,
      };
    }
    if (input.kind === "steer" && this.activeAttemptAbort && !this.activeAttemptAbort.signal.aborted) {
      if (activeTracker) activeTracker.preemptedBy = input.commandId;
      this.activeAttemptAbort.abort(new DOMException("Preempted by steer command", "AbortError"));
    }
  }

  requireFullReplay(): void { this.forceFullReplayUntilDispatched = true; }

  get forceFullReplay(): boolean {
    return this.forceFullReplayUntilDispatched;
  }

  beginStep(isConvergenceStep: boolean): void {
    const first = this.parkedAfterSeq === undefined ? undefined : this.inbox.find(q => q.kind === "append_input");
    const afterPark = first !== undefined && first.seq > this.parkedAfterSeq!;
    this.parkedAfterSeq = undefined;
    this.stepAllowsTurnBoundaryAppend = !isConvergenceStep && (afterPark || this.allowAppendDrainOnNextStep);
    this.allowAppendDrainOnNextStep = false;
  }

  /**
   * Called under per-run control lock at the natural turn-completion boundary.
   * Returns `true` if queued inputs require another step (enabling append drain when appropriate).
   */
  hasPendingInputsAtTurnEndLocked(): boolean {
    if (this.inbox.length === 0) return false;
    if (this.inbox.some((q) => q.kind === "append_input")) {
      this.allowAppendDrainOnNextStep = true;
    }
    return true;
  }

  /**
   * Peek step-boundary queued inputs WITHOUT splicing inbox, writing `user_input`,
   * emitting `steer_absorbed`, or marking receipts consumed until verifiable stream delivery.
   */
  async peekStagedInputsForStep() {
    return this.withControlLock(async () => {
      const inputs = this.inbox.filter(q => q.kind === "steer" && !q.pendingInFlightAttemptId);
      if (!inputs.length && this.stepAllowsTurnBoundaryAppend) {
        const append = this.inbox.find(q => q.kind === "append_input");
        if (append) inputs.push(append);
      }
      return { inputs, version: this.commitChannel.version };
    });
  }

  buildPreviewUserItems(staged: readonly QueuedInput[], step: number): readonly CanonicalItem[] {
    if (staged.length === 0) return [];
    let previewSeq = this.commitChannel.nextSeqValue;
    return staged.map((queued) => {
      previewSeq += 1;
      return {
        kind: "user_input",
        seq: previewSeq,
        acceptedSeq: queued.seq,
        seenAtStep: step,
        deliveryMode: queued.kind === "steer" ? "step_replay" : "append",
        commandId: queued.commandId,
        parts: queued.parts,
        ...(queued.metadata ? { metadata: queued.metadata } : {}),
      };
    });
  }

  /**
   * Atomically commits the exact frozen batch of staged inputs projected into THIS attempt upon
   * receiving positive remote delivery evidence.
   */
  async commitStagedInputsOnDelivery(input: {
    readonly attemptStagedInputs: readonly QueuedInput[];
    readonly step: number;
    readonly onAfterCommit: () => void;
  }): Promise<void> {
    if (input.attemptStagedInputs.length === 0) return;
    await this.withControlLock(async () => {
      if (this.commitChannel.closed) return;
      const toCommit: QueuedInput[] = [];
      for (const entry of input.attemptStagedInputs) {
        const idx = this.inbox.indexOf(entry);
        if (idx >= 0) {
          this.inbox.splice(idx, 1);
          toCommit.push(entry);
        }
      }
      if (toCommit.length === 0) {
        return;
      }

      const batchEntries: JournalRecord["entry"][] = [];
      const consumedMeta: {
        readonly commandId: string;
        readonly deliveryMode: "step_replay" | "append";
      }[] = [];

      for (const entry of toCommit) {
        const deliveryMode = entry.kind === "steer" ? "step_replay" : "append";
        if (entry.kind === "append_input") {
          this.stepAllowsTurnBoundaryAppend = false;
        }
        const userItem: CanonicalItem = {
          kind: "user_input",
          seq: this.commitChannel.nextSeq(),
          acceptedSeq: entry.seq,
          seenAtStep: input.step,
          deliveryMode,
          commandId: entry.commandId,
          parts: entry.parts,
          ...(entry.metadata ? { metadata: entry.metadata } : {}),
        };
        batchEntries.push({ kind: "canonical", item: userItem });
        if (this.recordPendingInputs) {
          batchEntries.push({
            kind: "notification_consumed",
            requestId: entry.commandId,
            slot: { kind: "input", commandId: entry.commandId },
            commandId: entry.commandId,
          });
        }
        if (entry.digest) {
          batchEntries.push({
              kind: "command_receipt",
              commandId: entry.commandId,
              digest: entry.digest,
              receipt: {
                runId: this.runId,
                commandId: entry.commandId,
                status: "consumed",
                acceptedSeq: entry.seq,
                seenAtStep: input.step,
                deliveryMode,
              },
          });
        }
        if (entry.kind === "steer") {
          const absorbedFact: FactEvent = {
            channel: "fact",
            runId: this.runId,
            seq: this.commitChannel.nextSeq(),
            version: 0,
            type: "steer_absorbed",
            commandId: entry.commandId,
            seenAtStep: input.step,
            deliveryMode: "step_replay",
          };
          batchEntries.push({ kind: "fact", event: absorbedFact });
        }
        consumedMeta.push({ commandId: entry.commandId, deliveryMode });
      }

      await this.commitChannel.commitKnownOutcome(batchEntries, {
        onCanonical: this.onCanonicalItem,
        onCommitted: () => {
          for (const meta of consumedMeta) {
            this.knownCommandIds.add(meta.commandId);
            this.receipts.markConsumed(this.runId, meta.commandId, {
              seenAtStep: input.step,
              deliveryMode: meta.deliveryMode,
            });
          }
        },
      });
      input.onAfterCommit();
    });
  }

  beginAttempt(attemptId: string, step: number, runAbortSignal: AbortSignal) {
    const tracker: AttemptHandoffTracker = {
      attemptId,
      step,
      windowAbort: new AbortController(),
      failedOrAborted: false,
      windowClosed: false,
      hadInFlightSteerAttempt: false,
      unconfirmedSteerCount: 0,
      unconfirmedSteerHandoff: false,
      pendingHandoffs: new Set(),
    };
    const attemptAbort = new AbortController();
    // Only an admitted request can receive a native handoff or be preempted.
    const onStart = () => {
      this.attemptHandoffs.set(attemptId, tracker);
      this.activeAttemptId = attemptId;
      this.activeAttemptAbort = attemptAbort;
    };
    const forwardRunAbort = (): void => attemptAbort.abort(runAbortSignal.reason);
    runAbortSignal.addEventListener("abort", forwardRunAbort, { once: true });
    const detach = (): void => {
      runAbortSignal.removeEventListener("abort", forwardRunAbort);
      if (this.activeAttemptAbort === attemptAbort) {
        this.activeAttemptAbort = undefined;
      }
    };
    if (runAbortSignal.aborted) forwardRunAbort();
    return { tracker, attemptAbort, onStart, detach };
  }

  finishAttemptStream(
    attemptId: string,
    tracker: AttemptHandoffTracker,
    failedOrAborted: boolean,
    detachAbort: () => void,
  ): void {
    if (failedOrAborted) {
      tracker.failedOrAborted = true;
    }
    detachAbort();
    if (this.activeAttemptId === attemptId) {
      this.activeAttemptId = undefined;
    }
  }

  /**
   * Bounded convergence for per-attempt native steer handoff AFTER budget settlement
   * and BEFORE `assistant_turn` / `continuationToken` creation.
   */
  async convergeAttemptHandoffs(input: {
    readonly attemptId: string;
    readonly tracker: AttemptHandoffTracker;
    readonly canWait: boolean;
    readonly deadlineAtMs?: number;
    readonly steerHandoffGraceMs: number;
    readonly runAbortSignal: AbortSignal;
  }): Promise<{ readonly unconfirmedSteerHandoff: boolean }> {
    const { attemptId, tracker, canWait, deadlineAtMs, steerHandoffGraceMs, runAbortSignal } =
      input;
    if (!tracker.failedOrAborted && tracker.pendingHandoffs.size > 0 && canWait) {
      const remainingDeadlineMs =
        deadlineAtMs !== undefined ? Math.max(0, deadlineAtMs - Date.now()) : steerHandoffGraceMs;
      const effectiveGraceMs = Math.min(steerHandoffGraceMs, remainingDeadlineMs);
      await waitBoundedHandoffs([...tracker.pendingHandoffs], effectiveGraceMs, runAbortSignal);
    }

    await this.withControlLock(async () => {
      tracker.windowClosed = true;
      tracker.windowAbort.abort();
      if (tracker.hadInFlightSteerAttempt && tracker.unconfirmedSteerCount > 0) {
        tracker.unconfirmedSteerHandoff = true;
        this.forceFullReplayUntilDispatched = true;
      }
      for (const queued of this.inbox) {
        if (queued.pendingInFlightAttemptId === attemptId) {
          queued.pendingInFlightAttemptId = undefined;
        }
      }
      this.attemptHandoffs.delete(attemptId);
    });

    return { unconfirmedSteerHandoff: tracker.unconfirmedSteerHandoff };
  }

  finishReplay(required: boolean): void {
    this.forceFullReplayUntilDispatched = required;
  }

  async admitInputLocked(
    commandId: string, digest: string,
    command: Extract<EngineCommand, { type: "append_input" | "steer" }>,
    supportsNativeSteer: boolean,
  ): Promise<{ receipt: CommandReceipt; steerPlan?: NativeSteerPlan }> {
    const { entries, receipt } = inputAdmission(
      this.runId, commandId, digest, command, this.commitChannel.nextSeq(), 0, this.recordPendingInputs,
    );
    let acceptedSeq = receipt.acceptedSeq!;
    try {
      await this.commitChannel.commitEntries(entries, {
        validateAdmission: () => {
          const prior = this.receipts.get(this.runId, commandId);
          if (prior) {
            if (prior.digest !== digest) throw new IdempotencyConflictError(commandId);
            throw new CommandAlreadyAdmittedExternallyError(commandId, prior.receipt);
          }
          assertInputCapacity(this.runId, this.inbox.length, this.maxInputQueueSize);
        },
        onFactCommitted: fact => { acceptedSeq = fact.seq; },
      });
    } catch (err) {
      if (!(err instanceof CommandAlreadyAdmittedExternallyError)) throw err;
      this.receipts.set(this.runId, commandId, digest, err.receipt);
      return { receipt: err.receipt };
    }
    const steerPlan = this.enqueueCommitted({
      commandId, digest, kind: command.type, seq: acceptedSeq, parts: command.parts, metadata: command.metadata,
    }, supportsNativeSteer);
    return { receipt: { ...receipt, acceptedSeq }, steerPlan };
  }

  /**
   * Phases 2 & 3 of native `steerInFlight` (NON-BLOCKING for `submit()`, fenced by `tracker.windowClosed`).
   */
  launchNativeSteerHandoff(
    plan: NativeSteerPlan,
    deps: {
      readonly modelPort: ModelPort;
      readonly runAbortSignal: AbortSignal;
      readonly isRunStopping: () => boolean;
    },
  ): void {
    const {
      tracker,
      targetAttemptId,
      targetStep,
      targetAttemptSignal,
      queuedEntry,
      acceptedSeq,
      commandId,
      digest,
    } = plan;

    const trackedHandoff: Promise<void> = (async (): Promise<void> => {
      let steered = false;
      try {
        steered = await raceBoolWithAbort(
          Promise.resolve().then(() => deps.isRunStopping() || tracker.windowClosed || targetAttemptSignal?.aborted
            ? false : deps.modelPort.steerInFlight!(targetAttemptId, queuedEntry.parts)),
          [deps.runAbortSignal, targetAttemptSignal, tracker.windowAbort.signal],
        );
      } catch {
        steered = false;
      }

      // Once the attempt window or run has already closed, detach immediately without reacquiring locks.
      if (tracker.windowClosed || this.commitChannel.closed) {
        return;
      }

      await this.withControlLock(async () => {
        if (queuedEntry.pendingInFlightAttemptId === targetAttemptId) {
          queuedEntry.pendingInFlightAttemptId = undefined;
        }

        if (
          steered &&
          !tracker.windowClosed &&
          !tracker.failedOrAborted &&
          !this.commitChannel.closed &&
          !deps.isRunStopping()
        ) {
          const idx = this.inbox.indexOf(queuedEntry);
          if (idx >= 0) {
            tracker.unconfirmedSteerCount = Math.max(0, tracker.unconfirmedSteerCount - 1);
            this.inbox.splice(idx, 1);
            const canonicalUserItem: CanonicalItem = {
              kind: "user_input",
              seq: this.commitChannel.nextSeq(),
              acceptedSeq,
              seenAtStep: targetStep,
              deliveryMode: "native_in_flight",
              absorbedInAttemptId: targetAttemptId,
              commandId,
              parts: queuedEntry.parts,
              ...(queuedEntry.metadata ? { metadata: queuedEntry.metadata } : {}),
            };
            const absorbedFact: FactEvent = {
              channel: "fact",
              runId: this.runId,
              seq: this.commitChannel.nextSeq(),
              version: 0,
              type: "steer_absorbed",
              commandId,
              seenAtStep: targetStep,
              deliveryMode: "native_in_flight",
            };
            const nativeEntries: JournalRecord["entry"][] = [
              { kind: "canonical", item: canonicalUserItem },
              { kind: "fact", event: absorbedFact },
            ];
            const nativeReceipt: CommandReceipt = {
              runId: this.runId,
              commandId,
              status: "consumed",
              acceptedSeq,
              seenAtStep: targetStep,
              deliveryMode: "native_in_flight",
            };
            if (this.recordPendingInputs) {
              nativeEntries.push(
                {
                  kind: "notification_consumed",
                  requestId: commandId,
                  slot: { kind: "input", commandId },
                  commandId,
                },
              );
            }
            if (digest) nativeEntries.push({ kind: "command_receipt", commandId, digest, receipt: nativeReceipt });
            await this.commitChannel.commitKnownOutcome(nativeEntries, {
              onCanonical: this.onCanonicalItem,
              onCommitted: () => {
                this.knownCommandIds.add(commandId);
                if (digest) {
                  this.receipts.set(this.runId, commandId, digest, nativeReceipt);
                } else {
                  this.receipts.markConsumed(this.runId, commandId, {
                    seenAtStep: targetStep,
                    deliveryMode: "native_in_flight",
                  });
                }
              },
            });
            return;
          }
        }

        // Unverified / rejected native steer: force clean full replay, preserve inbox entry, preempt if still running.
        tracker.unconfirmedSteerHandoff = true;
        this.forceFullReplayUntilDispatched = true;
        if (
          !tracker.windowClosed &&
          !this.commitChannel.closed &&
          !deps.isRunStopping() &&
          this.activeAttemptId === targetAttemptId &&
          this.activeAttemptAbort &&
          !this.activeAttemptAbort.signal.aborted
        ) {
          tracker.preemptedBy = commandId;
          this.activeAttemptAbort.abort(
            new DOMException(
              "Preempted by steer fallback after unverified steerInFlight",
              "AbortError",
            ),
          );
        }
      });
    })()
      .catch(() => undefined)
      .finally(() => {
        tracker.pendingHandoffs.delete(trackedHandoff);
      });

    tracker.pendingHandoffs.add(trackedHandoff);
  }

  /**
   * Phase 1 of terminal sealing under per-run control lock: closes active attempt handoff windows
   * and returns a snapshot of unconsumed inputs WITHOUT splicing `inbox` until `run_terminal` commits.
   */
  closeWindowsAndPeekUnconsumedLocked(): UnconsumedInputRecord[] {
    for (const tracker of this.attemptHandoffs.values()) {
      tracker.windowClosed = true;
      tracker.windowAbort.abort();
    }
    this.attemptHandoffs.clear();
    return this.inbox.map((item) => ({
      commandId: item.commandId,
      seq: item.seq,
      kind: item.kind,
      parts: item.parts,
      ...(item.metadata && {metadata:item.metadata}),
    }));
  }

  /** Phase 2 of terminal sealing: drains `inbox` ONLY after `run_terminal` journal commit succeeds. */
  finalizeSealedInboxLocked(): void {
    this.inbox.splice(0);
  }
}
