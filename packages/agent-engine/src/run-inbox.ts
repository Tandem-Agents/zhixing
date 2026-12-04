import {
  CommandAlreadyAdmittedExternallyError,
  type RunCommitChannel,
} from "./commit-channel.js";
import {
  type CanonicalItem,
  type CommandReceipt,
  type FactEvent,
  type InputPart,
  type JournalRecord,
  type ModelPort,
  type UnconsumedInputRecord,
} from "./contracts.js";
import { raceBoolWithAbort, waitBoundedHandoffs } from "./stream-consumer.js";

export interface QueuedInput {
  readonly commandId: string;
  readonly seq: number;
  readonly kind: "append_input" | "steer";
  readonly parts: readonly InputPart[];
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly digest?: string;
  pendingInFlightAttemptId?: string;
}

export interface AttemptHandoffTracker {
  readonly attemptId: string;
  readonly step: number;
  readonly windowAbort: AbortController;
  failedOrAborted: boolean;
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
    for (const existing of table.values()) {
      if (existing.receipt.status === "accepted_in_run") {
        existing.receipt = {
          ...existing.receipt,
          status: "sealed_unconsumed",
          terminalSeq,
        };
      }
    }
  }

  deleteRun(runId: string): void {
    this.byRun.delete(runId);
  }
}

/**
 * Per-run input queue, staged delivery accounting, and 3-phase `steerInFlight` coordinator.
 *
 * Encapsulates all input/steer flags (`forceFullReplayUntilDispatched`, `activeAttemptSteerPreempted`,
 * `allowAppendDrainOnNextStep`, `stepAllowsTurnBoundaryAppend`, `activeAttemptId`, `activeAttemptAbort`,
 * and per-attempt `AttemptHandoffTracker` lifecycles) behind explicit invariant-preserving transitions.
 */
export class RunInboxCoordinator {
  private readonly inbox: QueuedInput[] = [];
  private readonly knownCommandIds = new Set<string>();
  private readonly attemptHandoffs = new Map<string, AttemptHandoffTracker>();
  private activeAttemptId?: string;
  private activeAttemptAbort?: AbortController;
  private activeAttemptSteerPreempted = false;
  private forceFullReplayUntilDispatched = false;
  private allowAppendDrainOnNextStep = false;
  private stepAllowsTurnBoundaryAppend = false;

  constructor(
    readonly runId: string,
    private readonly maxInputQueueSize: number,
    private readonly commitChannel: RunCommitChannel,
    private readonly receipts: CommandReceiptStore,
    private readonly withControlLock: <T>(fn: () => Promise<T>) => Promise<T>,
    private readonly onCanonicalItem: (item: CanonicalItem) => void,
    private readonly persistDurableInbox = false,
  ) {}

  private assertCapacityAvailable(): void {
    if (this.inbox.length >= this.maxInputQueueSize) {
      throw new Error(
        `Input queue capacity (${this.maxInputQueueSize}) exceeded for run "${this.runId}".`,
      );
    }
  }

  /**
   * Re-hydrates admitted-but-unconsumed inputs recovered from durable journal after crash/park
   * so they are delivered on the next model step (or sealed into `unconsumedInputs[]` on cancel).
   */
  rehydrateQueuedInputs(entries: readonly QueuedInput[]): void {
    for (const entry of entries) {
      if (
        this.knownCommandIds.has(entry.commandId) ||
        this.inbox.some((existing) => existing.commandId === entry.commandId)
      ) {
        continue;
      }
      this.assertCapacityAvailable();
      this.knownCommandIds.add(entry.commandId);
      this.inbox.push({ ...entry });
      if (entry.kind === "append_input") {
        this.allowAppendDrainOnNextStep = true;
      }
    }
  }

  hasUnsealedPendingInputsLocked(sealedUnconsumed: readonly UnconsumedInputRecord[]): boolean {
    if (sealedUnconsumed.length === 0) {
      return this.inbox.length > 0;
    }
    const sealedIds = new Set(sealedUnconsumed.map((u) => u.commandId));
    return this.inbox.some((item) => !sealedIds.has(item.commandId));
  }

  /**
   * Merges an already-persisted cross-engine `input_accepted` into this active run's inbox
   * (deduplicated by `commandId`), immediately returning a `NativeSteerPlan` if native
   * `steerInFlight` is available on the active stream or preempting the active attempt otherwise!
   */
  admitExternalInputLocked(input: {
    readonly commandId: string;
    readonly seq: number;
    readonly kind: "append_input" | "steer";
    readonly parts: readonly InputPart[];
    readonly digest?: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
    readonly supportsNativeSteer: boolean;
  }): { readonly newlyAdded: boolean; readonly steerPlan?: NativeSteerPlan } {
    if (
      this.knownCommandIds.has(input.commandId) ||
      this.inbox.some((existing) => existing.commandId === input.commandId)
    ) {
      return { newlyAdded: false };
    }
    this.assertCapacityAvailable();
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
      input.supportsNativeSteer &&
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
    this.inbox.push(queuedEntry);
    if (input.kind === "append_input") {
      this.allowAppendDrainOnNextStep = true;
    }

    if (targetAttemptId && activeTracker) {
      activeTracker.hadInFlightSteerAttempt = true;
      activeTracker.unconfirmedSteerCount += 1;
      return {
        newlyAdded: true,
        steerPlan: {
          tracker: activeTracker,
          targetAttemptId,
          targetStep: activeTracker.step,
          targetAttemptSignal: this.activeAttemptAbort?.signal,
          queuedEntry,
          acceptedSeq: input.seq,
          commandId: input.commandId,
          digest: input.digest ?? "",
          initialReceipt,
        },
      };
    }

    if (input.kind === "steer") {
      this.preemptActiveAttemptForExternalSteer();
    }
    return { newlyAdded: true };
  }

  get forceFullReplay(): boolean {
    return this.forceFullReplayUntilDispatched;
  }

  beginStep(isConvergenceStep: boolean): void {
    this.stepAllowsTurnBoundaryAppend = this.allowAppendDrainOnNextStep && !isConvergenceStep;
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
  async peekStagedInputsForStep(): Promise<readonly QueuedInput[]> {
    return this.withControlLock(async () => {
      const steers: QueuedInput[] = [];
      for (const queued of this.inbox) {
        if (queued.kind === "steer" && !queued.pendingInFlightAttemptId) {
          steers.push(queued);
        }
      }
      if (steers.length > 0) return steers;
      if (this.stepAllowsTurnBoundaryAppend) {
        const firstAppend = this.inbox.find((q) => q.kind === "append_input");
        if (firstAppend) return [firstAppend];
      }
      return [];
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
    readonly onStagedSpliced?: () => void;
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
      input.onStagedSpliced?.();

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
        if (this.persistDurableInbox) {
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

  beginAttempt(attemptId: string, step: number): AttemptHandoffTracker {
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
    this.attemptHandoffs.set(attemptId, tracker);
    this.activeAttemptId = attemptId;
    this.activeAttemptSteerPreempted = false;
    return tracker;
  }

  cleanupAttemptBeforeStream(attemptId: string): void {
    const tracker = this.attemptHandoffs.get(attemptId);
    if (tracker) {
      tracker.windowClosed = true;
      tracker.windowAbort.abort();
      this.attemptHandoffs.delete(attemptId);
    }
    if (this.activeAttemptId === attemptId) {
      this.activeAttemptId = undefined;
    }
  }

  attachAttemptAbort(runAbortSignal: AbortSignal): {
    readonly attemptAbort: AbortController;
    readonly detach: () => void;
    readonly alreadyAborted: boolean;
  } {
    const attemptAbort = new AbortController();
    this.activeAttemptAbort = attemptAbort;
    const forwardRunAbort = (): void => attemptAbort.abort(runAbortSignal.reason);
    runAbortSignal.addEventListener("abort", forwardRunAbort, { once: true });
    const detach = (): void => {
      runAbortSignal.removeEventListener("abort", forwardRunAbort);
      if (this.activeAttemptAbort === attemptAbort) {
        this.activeAttemptAbort = undefined;
      }
    };
    if (runAbortSignal.aborted) {
      attemptAbort.abort(runAbortSignal.reason);
      detach();
      return { attemptAbort, detach, alreadyAborted: true };
    }
    return { attemptAbort, detach, alreadyAborted: false };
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

  noteAttemptCompletedCleanly(input: {
    readonly remoteDelivered: boolean;
    readonly receivedTurnEnd: boolean;
    readonly hasStreamError: boolean;
    readonly usedContinuationToken: boolean;
    readonly unconfirmedSteerHandoff: boolean;
  }): void {
    if (
      input.remoteDelivered &&
      input.receivedTurnEnd &&
      !input.hasStreamError &&
      !input.usedContinuationToken &&
      !input.unconfirmedSteerHandoff
    ) {
      this.forceFullReplayUntilDispatched = false;
    }
  }

  consumeSteerPreempted(): boolean {
    if (!this.activeAttemptSteerPreempted) return false;
    this.activeAttemptSteerPreempted = false;
    return true;
  }

  preemptActiveAttemptForExternalSteer(): void {
    if (this.activeAttemptAbort && !this.activeAttemptAbort.signal.aborted) {
      this.activeAttemptSteerPreempted = true;
      this.activeAttemptAbort.abort(
        new DOMException("Preempted by external steer command", "AbortError"),
      );
    }
  }

  /**
   * Phase 1 of `submit(append_input | steer)` inside per-run control lock (ZERO external I/O!).
   */
  async admitInputLocked(input: {
    readonly commandId: string;
    readonly digest: string;
    readonly kind: "append_input" | "steer";
    readonly parts: readonly InputPart[];
    readonly metadata?: Readonly<Record<string, unknown>>;
    readonly supportsNativeSteer: boolean;
  }): Promise<
    | { readonly mode: "queued"; readonly receipt: CommandReceipt }
    | { readonly mode: "native_steer"; readonly steerPlan: NativeSteerPlan }
  > {
    this.assertCapacityAvailable();

    const acceptedSeq = this.commitChannel.nextSeq();
    const fact: FactEvent = {
      channel: "fact",
      runId: this.runId,
      seq: acceptedSeq,
      version: 0,
      type: "input_accepted",
      commandId: input.commandId,
      kind: input.kind,
    };
    const draftReceipt: CommandReceipt = {
      runId: this.runId,
      commandId: input.commandId,
      status: "accepted_in_run",
      acceptedSeq,
    };
    const admitEntries: JournalRecord["entry"][] = [{ kind: "fact", event: fact }];
    if (this.persistDurableInbox) {
      admitEntries.push(
        {
          kind: "buffered_notification",
          requestId: input.commandId,
          slot: { kind: "input", commandId: input.commandId },
          commandId: input.commandId,
          payload: {
            notificationKind: "queued_input",
            kind: input.kind,
            parts: input.parts,
            digest: input.digest,
            ...(input.metadata ? { metadata: input.metadata } : {}),
          },
        },
      );
    }
    admitEntries.push({ kind: "command_receipt", commandId: input.commandId, digest: input.digest, receipt: draftReceipt });
    let committedAcceptedSeq = acceptedSeq;
    try {
      await this.commitChannel.commitEntries(admitEntries, {
        validateAfterExternalSync: () => this.assertCapacityAvailable(),
        onFactCommitted: (committedFact) => {
          if (
            committedFact.type === "input_accepted" &&
            committedFact.commandId === input.commandId
          ) {
            committedAcceptedSeq = committedFact.seq;
          }
        },
      });
    } catch (err) {
      if (err instanceof CommandAlreadyAdmittedExternallyError) {
        this.receipts.set(this.runId, input.commandId, input.digest, err.receipt);
        return { mode: "queued", receipt: err.receipt };
      }
      throw err;
    }

    const initialReceipt: CommandReceipt = {
      ...draftReceipt,
      acceptedSeq: committedAcceptedSeq,
    };

    const activeTracker =
      this.activeAttemptId !== undefined
        ? this.attemptHandoffs.get(this.activeAttemptId)
        : undefined;
    const canTryNativeSteer =
      input.kind === "steer" &&
      input.supportsNativeSteer &&
      this.activeAttemptId !== undefined &&
      activeTracker !== undefined &&
      !activeTracker.windowClosed &&
      this.activeAttemptAbort !== undefined &&
      !this.activeAttemptAbort.signal.aborted;

    const targetAttemptId = canTryNativeSteer ? this.activeAttemptId : undefined;
    const queuedEntry: QueuedInput = {
      commandId: input.commandId,
      seq: committedAcceptedSeq,
      kind: input.kind,
      parts: input.parts,
      digest: input.digest,
      ...(input.metadata ? { metadata: input.metadata } : {}),
      ...(targetAttemptId ? { pendingInFlightAttemptId: targetAttemptId } : {}),
    };
    this.knownCommandIds.add(input.commandId);
    this.inbox.push(queuedEntry);

    this.receipts.set(this.runId, input.commandId, input.digest, initialReceipt);

    if (targetAttemptId && activeTracker) {
      activeTracker.hadInFlightSteerAttempt = true;
      activeTracker.unconfirmedSteerCount += 1;
      return {
        mode: "native_steer",
        steerPlan: {
          tracker: activeTracker,
          targetAttemptId,
          targetStep: activeTracker.step,
          targetAttemptSignal: this.activeAttemptAbort?.signal,
          queuedEntry,
          acceptedSeq: committedAcceptedSeq,
          commandId: input.commandId,
          digest: input.digest,
          initialReceipt,
        },
      };
    }

    if (
      input.kind === "steer" &&
      this.activeAttemptAbort &&
      !this.activeAttemptAbort.signal.aborted
    ) {
      this.activeAttemptSteerPreempted = true;
      this.activeAttemptAbort.abort(new DOMException("Preempted by steer command", "AbortError"));
    }

    return { mode: "queued", receipt: initialReceipt };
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
          Promise.resolve().then(() =>
            deps.modelPort.steerInFlight!(targetAttemptId, queuedEntry.parts),
          ),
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
            if (this.persistDurableInbox) {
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
          this.activeAttemptSteerPreempted = true;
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
    }));
  }

  /** Phase 2 of terminal sealing: drains `inbox` ONLY after `run_terminal` journal commit succeeds. */
  finalizeSealedInboxLocked(): void {
    this.inbox.splice(0);
  }
}
