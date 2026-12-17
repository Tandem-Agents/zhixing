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
  type UnconsumedInputRecord,
  type EngineCommand,
} from "./contracts.js";
import { pendingSteer, resolveTurnControl } from "./attempt-state.js";
import { JournalOperationFailure } from "./journal-state-reducer.js";

export interface QueuedInput {
  readonly commandId: string;
  readonly seq: number;
  readonly kind: "append_input" | "steer";
  readonly parts: readonly InputPart[];
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly digest?: string;
  /** The authoritative receiver had already entered this request at admission. */
  readonly activeAttemptId?: string;
}

function deliveryMode(input: QueuedInput, nativeAttempt?: string) {
  return input.kind === "append_input" ? "append" : nativeAttempt === undefined ? "step_replay" : "native_in_flight";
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
  private active?: { readonly attemptId: string; readonly onSteer: () => void };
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

  enqueueCommitted(input: QueuedInput): void {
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

    const active = input.kind === "steer" ? this.active : undefined;
    const queuedEntry: QueuedInput = active ? { ...input, activeAttemptId: active.attemptId } : input;
    const later = this.inbox.findIndex(queued => queued.seq > input.seq);
    if (later < 0) this.inbox.push(queuedEntry);
    else this.inbox.splice(later, 0, queuedEntry);
    active?.onSteer();
  }

  /** Only a physically entered request can receive new directions. */
  attach(attemptId: string, onSteer: () => void) {
    const active = { attemptId, onSteer };
    this.active = active;
    return () => {
      if (this.active === active) this.active = undefined;
    };
  }

  nextSteer(attemptId: string, staged: readonly QueuedInput[]) {
    // A native confirmation cannot acknowledge a staged prefix.
    if (staged.length && this.inbox.includes(staged[0]!)) return;
    return this.inbox.find(q => q.kind === "steer" && q.activeAttemptId === attemptId);
  }

  resolveControl(turn: import("./contracts.js").DurableInFlightTurnState) {
    return resolveTurnControl(turn, this.inbox);
  }

  pendingSteer(attemptId: string) { return pendingSteer(this.inbox, attemptId); }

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
      const inputs = this.inbox.filter(q => q.kind === "steer");
      if (!inputs.length && this.stepAllowsTurnBoundaryAppend) {
        const append = this.inbox.find(q => q.kind === "append_input");
        if (append) inputs.push(append);
      }
      return { inputs, version: this.commitChannel.version };
    });
  }

  private userItem(
    entry: QueuedInput, seq: number, step: number, absorbedInAttemptId?: string,
  ) {
    return {
      kind: "user_input", seq, acceptedSeq: entry.seq, seenAtStep: step,
      deliveryMode: deliveryMode(entry, absorbedInAttemptId),
      ...(absorbedInAttemptId !== undefined && { absorbedInAttemptId }),
      commandId: entry.commandId, parts: entry.parts,
      ...(entry.metadata && { metadata: entry.metadata }),
    } satisfies CanonicalItem;
  }

  buildPreviewUserItems(staged: readonly QueuedInput[], step: number): readonly CanonicalItem[] {
    let seq = this.commitChannel.nextSeqValue;
    return staged.map(entry => this.userItem(entry, ++seq, step));
  }

  /** A positive delivery has one durable representation, regardless of transport. */
  async commitDelivered(inputs: readonly QueuedInput[], step: number, nativeAttempt?: string) {
    const entries: JournalRecord["entry"][] = [];
    for (const input of inputs) {
      const { commandId, digest, seq: acceptedSeq } = input;
      const item = this.userItem(input, this.commitChannel.nextSeq(), step, nativeAttempt);
      entries.push({ kind: "canonical", item });
      if (this.recordPendingInputs) entries.push({
        kind: "notification_consumed", requestId: commandId, slot: { kind: "input", commandId }, commandId,
      });
      const deliveryMode = item.deliveryMode;
      if (digest) entries.push({
        kind: "command_receipt", commandId, digest,
        receipt: { runId: this.runId, commandId, status: "consumed", acceptedSeq, seenAtStep: step, deliveryMode },
      });
      if (deliveryMode !== "append") entries.push({ kind: "fact", event: {
        channel: "fact", runId: this.runId, seq: this.commitChannel.nextSeq(), version: 0,
        type: "steer_absorbed", commandId, seenAtStep: step, deliveryMode,
      } });
    }
    const recorded = this.commitChannel.commitKnownOutcome(entries, {
      onCanonical: this.onCanonicalItem,
      onCommitted: () => {
        for (const input of inputs) {
          const index = this.inbox.indexOf(input);
          if (index >= 0) this.inbox.splice(index, 1);
          if (input.kind === "append_input") this.stepAllowsTurnBoundaryAppend = false;
          this.receipts.markConsumed(this.runId, input.commandId, {
            seenAtStep: step,
            deliveryMode: deliveryMode(input, nativeAttempt),
          });
        }
      },
    });
    try { await recorded; }
    catch (error) {
      // Backfill preserves delivery. Return the interruption separately so
      // the stream cannot mistake it for permission to continue reading.
      if (!(error instanceof JournalOperationFailure)) throw error;
      await this.commitChannel.flushPendingOutcomes();
      return error;
    }
  }

  finishReplay(required: boolean): void {
    this.forceFullReplayUntilDispatched = required;
  }

  async admitInputLocked(
    commandId: string, digest: string,
    command: Extract<EngineCommand, { type: "append_input" | "steer" }>,
  ): Promise<CommandReceipt> {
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
      return err.receipt;
    }
    this.enqueueCommitted({ commandId, digest, kind: command.type, seq: acceptedSeq, parts: command.parts, metadata: command.metadata });
    return { ...receipt, acceptedSeq };
  }

  /** Input disposition is fixed only by the successful terminal commit. */
  peekUnconsumedLocked(): UnconsumedInputRecord[] {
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
