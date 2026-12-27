/**
 * Language-agnostic pure data contracts, narrow four-way ports, and structured errors
 * for `@zhixing-ai/agent-engine`.
 */

import type { NormalizedTokenUsage } from "./model-usage.js";
export * from "./model-usage.js";
import type { ModelChargeObserver } from "./model-frames.js";
export { type ModelChargeObserver, MODEL_STREAM_LIMITS, ModelFrameSequence, ModelOutput, NON_COOPERATIVE_ABORT_GRACE_MS, readModelReply } from "./model-frames.js";

// ─── JSON Schema Contracts ───

export interface JsonSchemaProperty {
  readonly $schema?: string;
  readonly $id?: string;
  readonly title?: string;
  readonly type?: string | readonly string[];
  readonly description?: string;
  readonly enum?: readonly unknown[];
  readonly const?: unknown;
  readonly items?: JsonSchemaProperty;
  readonly prefixItems?: readonly JsonSchemaProperty[];
  readonly uniqueItems?: boolean;
  readonly properties?: Readonly<Record<string, JsonSchemaProperty>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | JsonSchemaProperty;
  readonly minProperties?: number;
  readonly maxProperties?: number;
  readonly propertyNames?: JsonSchemaProperty;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly exclusiveMinimum?: number;
  readonly exclusiveMaximum?: number;
  readonly multipleOf?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: string;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly allOf?: readonly JsonSchemaProperty[];
  readonly anyOf?: readonly JsonSchemaProperty[];
  readonly oneOf?: readonly JsonSchemaProperty[];
  readonly not?: JsonSchemaProperty;
  readonly $ref?: string;
  readonly $defs?: Readonly<Record<string, JsonSchemaProperty>>;
  readonly definitions?: Readonly<Record<string, JsonSchemaProperty>>;
  readonly default?: unknown;
  readonly examples?: readonly unknown[];
  readonly [key: string]: unknown;
}

export interface JsonSchemaObject extends JsonSchemaProperty {
  readonly type: "object";
  readonly properties?: Readonly<Record<string, JsonSchemaProperty>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | JsonSchemaProperty;
}

// ─── Model Origin & Modality ───

export type InputModality = "image" | "document";

export interface ModelOrigin {
  readonly provider: string;
  readonly endpoint: string;
  readonly authDomain: string;
  readonly protocol: string;
  readonly model: string;
}

export function isSameReasoningOrigin(a: ModelOrigin, b: ModelOrigin): boolean {
  return a.protocol === b.protocol && a.provider === b.provider && a.endpoint === b.endpoint &&
    a.authDomain === b.authDomain && a.model === b.model;
}

/** Narrow any `ModelOrigin` / `ModelTargetDescriptor` to pure serializable 5-field `ModelOrigin`. */
export function pickModelOrigin(origin: ModelOrigin): ModelOrigin {
  return Object.freeze({
    provider: origin.provider,
    endpoint: origin.endpoint,
    authDomain: origin.authDomain,
    protocol: origin.protocol,
    model: origin.model,
  });
}

export interface ModelTargetDescriptor extends ModelOrigin {
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly supportedModalities?: readonly InputModality[];
  readonly supportsNativeDeferLoading?: boolean;
  readonly supportsInlineToolBlocks?: boolean;
  readonly forbidsMediaInErrorToolResult?: boolean;
  readonly maxToolCallIdLength?: number;
  readonly toolCallIdPattern?: RegExp;
}

// ─── Content Parts & Canonical Append-Only Ledger ───

export interface ContentAddressedMediaRef {
  readonly mediaId: string;
  readonly sha256: string;
  readonly mediaType: string;
  readonly byteLength: number;
  readonly inlineDataBase64?: string;
  readonly url?: string;
  readonly originalRef?: string;
}

export interface TextPart {
  readonly type: "text";
  readonly text: string;
  /** Display the answer without interpreting it as a text tool proposal. */
  readonly refusal?: true;
  readonly blockId?: string;
  readonly phase?: "commentary" | "final_answer";
  readonly itemId?: string;
  readonly origin?: ModelOrigin;
}

export interface MediaPart {
  readonly type: "media";
  readonly modality: InputModality;
  readonly media: ContentAddressedMediaRef;
}

export type InputPart = TextPart | MediaPart;

export interface ReasoningBlock {
  readonly type: "reasoning";
  readonly origin: ModelOrigin;
  readonly summaryText?: string;
  readonly signature?: string;
  readonly encryptedContent?: string;
  readonly redactedPayload?: string;
  readonly opaqueStep?: string;
}

export type ToolActivity = "none" | "started" | "unknown";

export interface ToolAttemptView {
  readonly attemptId: string;
  readonly priorToolActivity: ToolActivity;
  readonly closedCalls: readonly Pick<ToolCallItem, "callKey" | "name">[];
}

export interface ToolCallItem {
  /** A port can defer this proposal without changing frame order or model history. */
  readonly release?: "after_turn";
  /** Original input when no argument object could be decoded. Never executable. */
  readonly invalidArgsJson?: string;
  readonly maxOutputBytes?: number;
  readonly type: "tool_call";
  readonly callKey: string;
  readonly providerCallId: string;
  readonly sourceIndex: number;
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly argsDigest: string;
  readonly effectIdempotencyKey: string;
  readonly isMetaWrapper?: boolean;
  readonly repairedFromText?: boolean;
}

export type AssistantBlock = ReasoningBlock | TextPart | ToolCallItem;

export interface ContinuationHandle {
  readonly origin: ModelOrigin;
  readonly responseId: string;
  readonly projectedItemCount: number;
  /** Canonical message prefix, system prompt and visible tool declarations covered by the response. */
  readonly prefixDigest?: string;
  /** Digest of the complete adapter-projected input, before the response itself. */
  readonly inputDigest?: string;
  /** Latest compaction checkpoint seq active when `responseId` was produced (0 if none). */
  readonly compactionSeq?: number;
}

export interface ArtifactSpillRef {
  readonly spillId: string;
  readonly sha256: string;
  readonly totalBytes: number;
  readonly inlineBytes: number;
}

export type ArtifactSpillStatus = "spilled" | "spill_failed" | "spill_incomplete";

export interface ToolWriteReceipt {
  readonly committed: boolean;
  readonly target: string;
  /** May be omitted on a response bound to the original operation. If supplied it must match that operation. */
  readonly effectIdempotencyKey?: string;
  readonly resourceVersionAfter?: string;
}

export type ToolSettlementStatus =
  | "ok"
  | "error"
  | "denied"
  | "cancelled"
  | "uncertain";

export interface UserInputItem {
  readonly kind: "user_input";
  readonly seq: number;
  readonly commandId: string;
  readonly parts: readonly InputPart[];
  readonly metadata?: Readonly<Record<string, unknown>>;
  /** Monotonic input_accepted seq recorded at admission (when distinct from canonical item seq). */
  readonly acceptedSeq?: number;
  /** 1-based step at which the model first saw this input. */
  readonly seenAtStep?: number;
  /** Distinguishes native mid-stream absorption vs step-boundary replay so full replay & stateful continuation stay exact. */
  readonly deliveryMode?: "initial" | "append" | "step_replay" | "native_in_flight";
  readonly absorbedInAttemptId?: string;
}

export interface AssistantTurnItem {
  readonly kind: "assistant_turn";
  readonly seq: number;
  readonly attemptId: string;
  readonly origin: ModelOrigin;
  readonly blocks: readonly AssistantBlock[];
  readonly stopReason:
    | "end_turn"
    | "tool_use"
    | "max_tokens"
    | "stop_sequence"
    | "content_filter"
    | "incomplete"
    | "interrupted";
  readonly usage?: NormalizedTokenUsage;
  readonly continuationToken?: ContinuationHandle;
}

/** A tool finish must be backed by a proposal from the model itself. */
export function isCompleteTurn(reason: AssistantTurnItem["stopReason"], blocks: readonly AssistantBlock[] = []): boolean {
  return reason === "tool_use" ? blocks.some(b => b.type === "tool_call" && !b.repairedFromText)
    : reason === "end_turn" || reason === "stop_sequence";
}

export interface NestedCallOrigin {
  readonly parentCallKey: string;
  readonly index: number;
}

export interface ToolSettlementItem {
  readonly nested?: NestedCallOrigin;
  /** True proves entry. Null means an earlier dispatch is unresolved even
   * when notStartedReason explains why its replacement did not start. */
  readonly executionStarted?: true | null;
  readonly kind: "tool_settlement";
  readonly seq: number;
  readonly callKey: string;
  readonly providerCallId: string;
  readonly toolName: string;
  readonly status: ToolSettlementStatus;
  readonly content: readonly InputPart[];
  readonly isError: boolean;
  /** The executed binding came from this step's visibility strategy. */
  readonly isMetaTool?: true;
  readonly isMetaWrapper?: boolean;
  readonly triggeredTerminateAfterCall?: boolean;
  readonly terminateCallFailed?: boolean;
  /** This refusal ends the turn. Ordinary tool errors may still go back to the model. */
  readonly fatalDispatchFailure?: true;
  readonly outputTruncated?: boolean;
  readonly outputSha256?: string;
  readonly totalOutputBytes?: number;
  readonly spillRef?: ArtifactSpillRef;
  readonly spillStatus?: ArtifactSpillStatus;
  readonly spillError?: string;
  readonly writeReceipt?: ToolWriteReceipt;
  readonly notStartedReason?: string;
}

export interface ContextDeltaItem {
  readonly kind: "context_delta";
  readonly seq: number;
  readonly key: string;
  readonly value: string;
  readonly digest: string;
}

export interface CompactionCheckpointItem {
  readonly kind: "compaction_checkpoint";
  readonly seq: number;
  readonly branchId: string;
  readonly basePrefixDigest: string;
  readonly modelOriginKey: string;
  readonly policyRev: string;
  readonly cutBeforeSeq: number;
  readonly summaryText: string;
}

export type CanonicalItem =
  | UserInputItem
  | AssistantTurnItem
  | ToolSettlementItem
  | ContextDeltaItem
  | CompactionCheckpointItem;

// ─── Structured Errors ───

export type EngineErrorCode =
  | "capability_mismatch"
  | "durability_required"
  | "idempotency_conflict"
  | "version_conflict"
  | "stale_writer_epoch"
  | "start_authority_unavailable"
  | "execution_start_refused"
  | "journal_error"
  | "artifact_limit_exceeded"
  | "cross_authority_detach_rejected"
  | "subrun_limit_exceeded"
  | "cas_version_mismatch"
  | "budget_exceeded"
  | "budget_lease_non_revocable"
  | "budget_revocation_failed"
  | "cost_upper_bound_unverifiable"
  | "token_upper_bound_unverifiable"
  | "step_limit_exceeded"
  | "deadline_exceeded"
  | "context_overflow"
  | "model_error"
  | "model_stream_limit"
  | "protocol_conflict"
  | "cancelled"
  | "run_not_found";

export interface StructuredEngineError {
  readonly code: EngineErrorCode;
  readonly message: string;
  readonly retryable?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
}

export type CapabilityMismatchKind = InputModality | "tool_call_id";

export class CapabilityMismatchError extends Error {
  override readonly name = "CapabilityMismatchError";
  readonly code = "capability_mismatch" as const;
  readonly zeroConsumption = true as const;

  constructor(
    readonly modality: CapabilityMismatchKind,
    readonly model: string,
    message?: string,
  ) {
    super(
      message ??
        (modality === "tool_call_id"
          ? `Model "${model}" toolCallId constraints cannot be satisfied deterministically; request rejected before dispatch with zero consumption.`
          : `Model "${model}" does not support input modality "${modality}"; request rejected before dispatch with zero consumption.`),
    );
  }
}

export type DurabilityRequiredReason =
  | "cross_restart_approval"
  | "background_handoff"
  | "non_replayable_durable_write";

export class DurabilityRequiredError extends Error {
  override readonly name = "DurabilityRequiredError";
  readonly code = "durability_required" as const;

  constructor(
    readonly reason: DurabilityRequiredReason,
    readonly callKey?: string,
    message?: string,
  ) {
    super(
      message ??
        `Durable JournalPort required for "${reason}"${callKey ? ` (callKey=${callKey})` : ""}; refused pre-dispatch with zero external side effects.`,
    );
  }
}

export class MemoryJournalCapacityError extends Error {
  readonly code = "memory_journal_capacity";
  constructor(readonly capacity: number) {
    super(`Memory journal has reached its capacity of ${capacity} run identities.`);
    this.name = "MemoryJournalCapacityError";
  }
}

export class IdempotencyConflictError extends Error {
  override readonly name = "IdempotencyConflictError";
  readonly code = "idempotency_conflict" as const;

  constructor(
    readonly key: string,
    message?: string,
  ) {
    super(
      message ??
        `Idempotency key "${key}" was already used with a different payload.`,
    );
  }
}

export class VersionConflictError extends Error {
  override readonly name = "VersionConflictError";
  readonly code = "version_conflict" as const;

  constructor(
    readonly runId: string,
    readonly expectedVersion: number,
    readonly actualVersion: number,
  ) {
    super(
      `Journal version conflict for run "${runId}": expected ${expectedVersion}, actual ${actualVersion}.`,
    );
  }
}

export class CommandAlreadyAdmittedExternallyError extends Error {
  override readonly name = "CommandAlreadyAdmittedExternallyError";
  readonly code = "command_already_admitted_externally" as const;

  constructor(
    readonly commandId: string,
    readonly receipt: CommandReceipt,
  ) {
    super(`Command "${commandId}" was already admitted externally with matching digest.`);
  }
}

export class SharedBudgetHeadroomChangedError extends Error {
  override readonly name = "SharedBudgetHeadroomChangedError";
  readonly code = "shared_budget_headroom_changed" as const;

  constructor(
    readonly parentRunId: string,
    readonly requestedTokens?: number,
    readonly remainingTokens?: number,
    readonly requestedCostMicros?: number,
    readonly remainingCostMicros?: number,
  ) {
    super(
      `Shared root budget headroom changed for parent "${parentRunId}" (requestedTokens=${requestedTokens ?? "none"}, remainingTokens=${remainingTokens ?? "none"}, requestedCostMicros=${requestedCostMicros ?? "none"}, remainingCostMicros=${remainingCostMicros ?? "none"}).`,
    );
  }
}

export type NotificationSlotTarget =
  | { readonly kind: "approval"; readonly requestId: string }
  | { readonly kind: "extjob_keyed"; readonly callKey: string; readonly jobId: string }
  | { readonly kind: "extjob_bare"; readonly jobId: string }
  | { readonly kind: "input"; readonly commandId: string };

/** Bijective JSON-tuple slot key isolating `(kind, ...identity)` over all arbitrary UTF-16 strings. */
export function encodeNotificationSlotKey(target: NotificationSlotTarget): string {
  switch (target.kind) {
    case "approval":
      return JSON.stringify(["approval", target.requestId]);
    case "extjob_keyed":
      return JSON.stringify(["extjob_keyed", target.callKey, target.jobId]);
    case "extjob_bare":
      return JSON.stringify(["extjob_bare", target.jobId]);
    case "input":
      return JSON.stringify(["input", target.commandId]);
  }
}

export function parseNotificationSlotKey(slotKey: string): NotificationSlotTarget | undefined {
  if (!slotKey.startsWith("[")) return undefined;
  try {
    const parsed: unknown = JSON.parse(slotKey);
    if (!Array.isArray(parsed)) return undefined;
    if (parsed.length === 2 && typeof parsed[1] === "string") {
      if (parsed[0] === "approval" && JSON.stringify(["approval", parsed[1]]) === slotKey) {
        return { kind: "approval", requestId: parsed[1] };
      }
      if (parsed[0] === "extjob_bare" && JSON.stringify(["extjob_bare", parsed[1]]) === slotKey) {
        return { kind: "extjob_bare", jobId: parsed[1] };
      }
      if (parsed[0] === "input" && JSON.stringify(["input", parsed[1]]) === slotKey) {
        return { kind: "input", commandId: parsed[1] };
      }
    }
    if (
      parsed.length === 3 &&
      parsed[0] === "extjob_keyed" &&
      typeof parsed[1] === "string" &&
      typeof parsed[2] === "string" &&
      JSON.stringify(["extjob_keyed", parsed[1], parsed[2]]) === slotKey
    ) {
      return { kind: "extjob_keyed", callKey: parsed[1], jobId: parsed[2] };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function getNotificationSlotRawId(target: NotificationSlotTarget): string {
  switch (target.kind) {
    case "approval":
      return target.requestId;
    case "extjob_keyed":
    case "extjob_bare":
      return target.jobId;
    case "input":
      return target.commandId;
  }
}

/** Resolves a `buffered_notification` entry (explicit `slot` or raw `JournalPort.append` payload) to its canonical slot key. */
export function resolveBufferedNotificationSlotKey(
  rawRequestId: string,
  payload: Readonly<Record<string, unknown>>,
  commandId?: string,
  slot?: NotificationSlotTarget,
): string {
  if (slot) {
    return encodeNotificationSlotKey(slot);
  }
  const kind = payload["notificationKind"];
  if (
    kind === "approval_decision" ||
    typeof payload["approved"] === "boolean" ||
    typeof payload["approvalRequestId"] === "string"
  ) {
    const reqId =
      typeof payload["approvalRequestId"] === "string" ? payload["approvalRequestId"] : rawRequestId;
    return encodeNotificationSlotKey({ kind: "approval", requestId: reqId });
  }
  if (kind === "queued_input" || Array.isArray(payload["parts"])) {
    return encodeNotificationSlotKey({ kind: "input", commandId: commandId ?? rawRequestId });
  }
  const jobId = typeof payload["jobId"] === "string" ? payload["jobId"] : rawRequestId;
  const callKey =
    typeof payload["callKey"] === "string" && payload["callKey"].length > 0
      ? payload["callKey"]
      : undefined;
  if (callKey) {
    return encodeNotificationSlotKey({ kind: "extjob_keyed", callKey, jobId });
  }
  return encodeNotificationSlotKey({ kind: "extjob_bare", jobId });
}

/** Resolves a `notification_consumed` entry to its canonical slot key. */
export function resolveConsumedNotificationSlotKey(
  rawRequestId: string,
  slot: NotificationSlotTarget | undefined,
  hasActiveSlot: (slotKey: string, requiredCommandId?: string) => boolean,
  options?: {
    readonly commandId?: string;
    readonly slotKeyByCommandId?: (commandId: string) => string | undefined;
    readonly hasKnownSlotForRequestId?: (slotKey: string) => boolean;
  },
): string {
  if (slot) {
    return encodeNotificationSlotKey(slot);
  }
  const cmdId = options?.commandId;
  const candidates = [
    encodeNotificationSlotKey({ kind: "extjob_bare", jobId: rawRequestId }),
    encodeNotificationSlotKey({ kind: "approval", requestId: rawRequestId }),
    encodeNotificationSlotKey({ kind: "input", commandId: rawRequestId }),
  ];
  if (cmdId !== undefined) {
    const bound = options?.slotKeyByCommandId?.(cmdId);
    if (bound !== undefined) {
      return bound;
    }
    for (const cand of candidates) {
      if (hasActiveSlot(cand, cmdId)) {
        return cand;
      }
    }
  } else if (options?.hasKnownSlotForRequestId) {
    const knownCandidates = candidates.filter((cand) => options.hasKnownSlotForRequestId!(cand));
    if (knownCandidates.length > 1) {
      throw new Error(
        `Ambiguous bare notification_consumed for requestId "${rawRequestId}" across multiple notification categories; specify slot or commandId.`,
      );
    }
    if (knownCandidates.length === 1) {
      return knownCandidates[0]!;
    }
  }
  for (const cand of candidates) {
    if (hasActiveSlot(cand)) {
      return cand;
    }
  }
  return encodeNotificationSlotKey({ kind: "extjob_bare", jobId: rawRequestId });
}

export class StaleWriterEpochError extends Error {
  override readonly name = "StaleWriterEpochError";
  readonly code = "stale_writer_epoch" as const;

  constructor(
    readonly runId: string,
    readonly suppliedEpoch: number,
    readonly currentEpoch: number,
    message?: string,
  ) {
    super(
      message ??
        `Stale writerEpoch for run "${runId}": supplied ${suppliedEpoch}, current ${currentEpoch}.`,
    );
  }
}

export class UnsupportedSchemaKeywordError extends Error {
  override readonly name = "UnsupportedSchemaKeywordError";
  readonly code = "unsupported_schema_keyword" as const;

  constructor(
    readonly keyword: string,
    readonly schemaPath: string,
    message?: string,
  ) {
    super(
      message ??
        `Unsupported or invalid JSON Schema constraint "${keyword}" at ${schemaPath}.`,
    );
  }
}

export class ArtifactLimitExceededError extends Error {
  override readonly name = "ArtifactLimitExceededError";
  readonly code = "artifact_limit_exceeded" as const;

  constructor(
    readonly limitKind: "max_artifact_bytes" | "max_artifact_count" | "max_total_bytes",
    readonly limitValue: number,
    readonly actualValue: number,
    message?: string,
  ) {
    super(
      message ??
        `Artifact spill limit "${limitKind}" exceeded: actual ${actualValue} > limit ${limitValue}.`,
    );
  }
}

export class CrossAuthorityMigrationError extends Error {
  override readonly name = "CrossAuthorityMigrationError";
  readonly code = "cross_authority_detach_rejected" as const;

  constructor(
    readonly parentRunId: string,
    readonly childRunId: string,
    message?: string,
  ) {
    super(
      message ??
        `Cross-authority mid-run detachSubRun rejected for parent="${parentRunId}" child="${childRunId}"; target authority does not share a single-transaction JournalPort.`,
    );
  }
}

export class SubRunLimitExceededError extends Error {
  override readonly name = "SubRunLimitExceededError";
  readonly code = "subrun_limit_exceeded" as const;

  constructor(
    readonly limitKind: "max_depth" | "max_active_subruns",
    readonly limitValue: number,
    readonly actualValue: number,
    message?: string,
  ) {
    super(
      message ??
        `Sub-run limit "${limitKind}" exceeded: actual ${actualValue} > limit ${limitValue}.`,
    );
  }
}

export interface DispatchFenceExecutionContext {
  readonly setLockAuxPid?: (auxPid: number | undefined) => Promise<void>;
}

export interface DispatchFenceVerifier {
  verify<T = void>(input: {
    readonly runId: string;
    readonly callKey?: string;
    readonly writerEpoch: number;
    readonly dispatchPermit?: string;
    readonly consumePermit?: boolean;
    readonly executeUnderFence?: (ctx: DispatchFenceExecutionContext) => Promise<T>;
  }): Promise<T> | T;
}

// ─── Tool & Governance Contracts ───

export type ToolEffectClass = "pure_read" | "stateful_local" | "external";

export type NormalizedResourceKey = string;

export interface ExternalJobCancelOutcome {
  /** True ONLY when the executor has verified the external job and all in-flight writes have fully stopped. */
  readonly writerStopped?: boolean;
  /** True ONLY when the target effect endpoint enforces writerEpoch fencing on the final write commit itself. */
  readonly finalCommitEpochFenced?: boolean;
}

/**
 * Optional structured execution evidence attached to an Error thrown by `ToolPort.execute()`.
 * The three axes are strictly orthogonal — NO field ever infers another axis once `execute()` has been invoked:
 *   1. Effect outcome (`effectFailedCleanly` / `effectNotStarted` — honored ONLY when the writer can no longer commit, preventing an unstopped queued edit from clearing `uncertain`);
 *   2. Writer liveness (`writerStopped` / `finalCommitEpochFenced`) — sole condition for releasing the call's target resource lock;
 *   3. External job creation (`noExternalJob`) — sole condition for excluding a post-dispatch call from bare `jobId` ownership candidates.
 * Absent verified evidence on a given axis, that axis fails closed (`uncertain` effect, target resource lock retained, external `jobId` ambiguity preserved).
 */
export interface ThrownToolExecutionEvidence {
  /** True ONLY when the tool adapter verified zero external/local mutation had started at error time (requires verified stop to clear `uncertain` or release target lock; NEVER implies `writerStopped` or `noExternalJob`). */
  readonly effectNotStarted?: boolean;
  /** True ONLY when the tool adapter verified the failure left zero unconfirmed effect (requires `writerStopped` in the current epoch; NEVER implies `noExternalJob`). */
  readonly effectFailedCleanly?: boolean;
  /** True ONLY when the tool adapter verified the writer and all in-flight writes have fully stopped (NEVER implies `effectFailedCleanly` or `noExternalJob`). */
  readonly writerStopped?: boolean;
  /** True ONLY when the target effect endpoint enforces writerEpoch fencing on the final write commit itself (NEVER implies `noExternalJob`). */
  readonly finalCommitEpochFenced?: boolean;
  /** True ONLY when the tool adapter verified no external jobId was ever created by this call (NEVER implies `writerStopped` or `effectFailedCleanly`). */
  readonly noExternalJob?: boolean;
}

export interface ExternalJobControlHandle {
  /**
   * Request cancellation of an external job. A bare `void` resolution acknowledges receipt of the stop request
   * only and does NOT release target resource lock protection until verified termination,
   * expiry of a final-commit-fenced epoch, or `onSettled` resolution.
   */
  readonly cancel?: () => Promise<void | ExternalJobCancelOutcome>;
  /** Optional promise that resolves ONLY once the background job and all in-flight writes have truly terminated. */
  readonly onSettled?: Promise<void>;
}

export interface ToolCompletedOutcome {
  readonly kind: "completed";
  readonly content: string | readonly InputPart[];
  readonly isError?: boolean;
  readonly writeReceipt?: ToolWriteReceipt;
  readonly outputTruncated?: boolean;
  readonly outputSha256?: string;
  readonly totalOutputBytes?: number;
  readonly spillRef?: ArtifactSpillRef;
  readonly spillStatus?: ArtifactSpillStatus;
  readonly spillError?: string;
}

export interface ToolAcceptedOutcome {
  readonly kind: "accepted";
  readonly jobId: string;
  readonly ownerEpoch: number;
  readonly targetResources: readonly NormalizedResourceKey[];
  readonly deadlineMs: number;
  /** True ONLY if the target effect endpoint enforces `ownerEpoch` fencing on the final write commit itself. */
  readonly finalCommitEpochFenced?: boolean;
  readonly controlHandle?: ExternalJobControlHandle;
}

/** A foreground tool hands its entire continuation to the engine. */
export interface ToolDelegateOutcome {
  readonly kind: "delegate";
  readonly input: string;
  readonly allowedTools?: readonly string[];
  readonly limits?: EngineLimits;
  readonly budgetSlice?: SubRunSpec["budgetSlice"];
}

export interface ForegroundPort {
  spawn(parentRunId: string, writerEpoch: number, callKey: string, request: ToolDelegateOutcome,
    resources: readonly NormalizedResourceKey[], readOnly: boolean, systemPrompt?: string): Promise<string>;
  inspect(parentRunId: string, callKey: string, childRunId: string,
    signal?: AbortSignal): Promise<(RunTerminal & { readonly durationMs?: number }) | "detached" | "waiting">;
}

/** Only final child evidence and the admitted call are visible to the text formatter. */
export interface ForegroundResult {
  readonly callKey: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly providerCallId: string;
  readonly runId: string;
  readonly status: RunTerminalStatus;
  readonly cancelAccepted: boolean;
  readonly finalOutputText: string;
  readonly error?: Pick<StructuredEngineError, "code" | "message" | "details">;
  readonly usage: NormalizedTokenUsage;
  readonly toolUses: number;
  /** Wall time from child opening to terminal seal, including any parked interval. */
  readonly durationMs?: number;
}

export type NestedBatchPlan = readonly { readonly name: string; readonly args: Readonly<Record<string, unknown>> }[];

export interface NestedBatchItemResult {
  readonly name: string;
  readonly status: string;
  readonly output: string;
  readonly notStartedReason?: string;
}

export type NestedToolInvocationOutcome =
  | {
      readonly kind: "settled";
      readonly settlement: ToolSettlementItem;
    }
  | {
      readonly kind: "parked_approval";
      readonly ticket: ApprovalTicketSpec;
      readonly record: DurableParkedApprovalRecord;
    }
  | {
      readonly kind: "parked_external_job";
      readonly record: DurableParkedExternalJobRecord;
      readonly verifiedSafe?: boolean;
    };

export interface ToolNestedBatchOutcome {
  /** Failure of the orchestration itself, independent of completed leaf outcomes. */
  readonly wrapperError?: string;
  readonly kind: "nested_batch";
  readonly results: readonly NestedBatchItemResult[];
  /** Present when a nested call inside a declarative `isBatchWrapper` tool parked durably. */
  readonly parked?: {
    readonly outcome: Exclude<NestedToolInvocationOutcome, { readonly kind: "settled" }>;
    readonly remainingCalls: readonly {
      readonly name: string;
      readonly args: Readonly<Record<string, unknown>>;
    }[];
  };
}

export type ToolExecutionOutcome =
  | ToolCompletedOutcome
  | ToolAcceptedOutcome
  | ToolDelegateOutcome
  | ToolNestedBatchOutcome;

/** Original receipt authority for recovery without an executable tool catalog. */
export type ReadEffectReceipt = (issued: Readonly<Pick<JournalDispatchState,
  "callKey" | "effectIdempotencyKey" | "writerEpoch" | "dispatchPermit" | "toolName" | "effectClass" | "conflictDomain"
>>) => Promise<ReconcileResult>;

export interface ReconcileResult {
  /** committed is the authoritative operation result even when no separate output is available.
   * Neither a job number nor proof of termination alone establishes a result. */
  readonly state: "committed" | "running" | "not_started" | "unknown";
  readonly jobId?: string;
  readonly outcome?: ToolCompletedOutcome;
  readonly writerStopped?: boolean;
  /** True ONLY when the target effect endpoint enforces writerEpoch fencing on the final write commit itself. */
  readonly finalCommitEpochFenced?: boolean;
  /** Optional handle to stop/await a running reconciled job on cancel/deadline. */
  readonly controlHandle?: ExternalJobControlHandle;
  readonly deadlineMs?: number;
}

export interface ToolExecutionRuntimeContext {
  /** After waiting for capacity or authorization, enter the operation in the
   * original dispatch's authority. Only the synchronous start runs under it. */
  readonly atStart?: <T>(enter: () => Promise<T>) => Promise<T>;
  /** Resources authorized at admission, for verification at the effect boundary. */
  readonly targetResources?: readonly NormalizedResourceKey[];
  /** Return completed output immediately. The engine owns clipping and deferred storage. */
  readonly deferOutput?: true;
  /** Effective byte ceiling for tools that transform a separate raw stream. */
  readonly maxInlineOutputBytes?: number;
  /** Submit the strategy's ordered leaves for durable execution. */
  readonly runBatch?: (plan: NestedBatchPlan) => Promise<ToolNestedBatchOutcome>;
  readonly runId: string;
  readonly callKey: string;
  readonly writerEpoch: number;
  readonly dispatchPermit: string;
  readonly effectIdempotencyKey: string;
  readonly abortSignal: AbortSignal;
  readonly spillPort?: ArtifactSpillPort;
  readonly expectedResourceVersion?: string;
  readonly emitProgress?: (delta: string) => void;
  /** Invoke a registered nested tool through the exact same engine policy, durability, lock, and journal gate. */
  readonly invokeNestedTool?: (
    toolName: string,
    args: Readonly<Record<string, unknown>>,
  ) => Promise<ToolSettlementItem>;
  /** Typed non-throwing nested invocation hook supporting discrete stack-releasing parks inside `isBatchWrapper` tools. */
  readonly invokeNestedToolWithPark?: (
    toolName: string,
    args: Readonly<Record<string, unknown>>,
  ) => Promise<NestedToolInvocationOutcome>;
}

export interface EngineToolSpec {
  readonly name: string;
  readonly description?: string;
  readonly schema: JsonSchemaObject;
  readonly version?: string;
  /** Fail-closed default is "external" when omitted. */
  readonly effectClass?: ToolEffectClass;
  /** Exact, trusted branches of one tool. All other inputs retain its declared ceiling. */
  readonly operations?: {
    readonly argument: string;
    readonly pureReads?: readonly string[];
    /** In a named domain without a resource resolver, the effect owner serializes these commands.
     * The domain still binds authorization, source order and receipts. */
    readonly ownerSerialized?: readonly string[];
  };
  /** Defaults to "*" when omitted. */
  readonly conflictDomain?: string;
  readonly durabilityRequirement?: "memory_ok" | "durable_journal_required";
  /** Background jobs require durability. Foreground tools only construct a delegate request.
   * Their effect class and resources bound every operation in the delegated subtree. */
  readonly executionMode?: "inline" | "background_job" | "foreground";
  /** Fixed by the host when registering a foreground delegate. Never read from model arguments. */
  readonly foregroundSystemPrompt?: string;
  /** Pure synchronous projection. A formatter may reject an unusable answer, never
   * manufacture success or an effect receipt. Bump the tool version when it changes. */
  readonly projectForegroundResult?: (result: ForegroundResult) => string | { readonly text: string; readonly isError: true };
  /** True ONLY when calling `execute` with the same `effectIdempotencyKey` is guaranteed by the target endpoint to be effect-side idempotent. */
  readonly supportsIdempotentReplay?: boolean;
  /** True ONLY when `execute` enforces `expectedResourceVersion` CAS / exclusive precondition checks before mutation. */
  readonly supportsCasPrecondition?: boolean;
  /** True ONLY on strategy-injected declarative batch wrappers whose canonical history stores a single wrapper settlement while nested calls run through `invokeNestedTool`. */
  readonly isBatchWrapper?: boolean;
  /** Optional pure projection for materializing a wrapper that failed before it started. */
  readonly describeBatch?: (args: Readonly<Record<string, unknown>>) => NestedBatchPlan | undefined;
  readonly deferLoading?: boolean;
  readonly maxOutputBytes?: number;
  readonly timeoutMs?: number;
  readonly resolveResources?: (
    args: Readonly<Record<string, unknown>>,
  ) => Promise<readonly NormalizedResourceKey[]> | readonly NormalizedResourceKey[];
  /** A version binds the target. Undefined means inspection failed. Null explicitly
   * declines automatic binding for an ordinary operation, never a strong precondition. */
  readonly inspectResourceVersion?: (
    args: Readonly<Record<string, unknown>>,
  ) => Promise<string | null | undefined> | string | null | undefined;
  /**
   * Optional pre-dispatch capability check for `(args, expectedResourceVersion)` so targets/platforms
   * unable to guarantee strong CAS preconditions fail closed BEFORE writing `dispatch_intent`.
   */
  readonly canEnforceCasPrecondition?: (
    args: Readonly<Record<string, unknown>>,
    expectedResourceVersion: string,
  ) =>
    | Promise<{ readonly supported: boolean; readonly reason?: string } | boolean>
    | { readonly supported: boolean; readonly reason?: string }
    | boolean;
  readonly execute: (
    args: Readonly<Record<string, unknown>>,
    ctx: ToolExecutionRuntimeContext,
  ) => Promise<ToolExecutionOutcome | string>;
  /** Inline receipts may use the original arguments to route a read to the owning authority. */
  readonly reconcile?: (callKeyOrJobId: string, args?: Readonly<Record<string, unknown>>) => Promise<ReconcileResult>;
}

/** A branch must be selected by the validated input, never by a model-supplied annotation. */
export function toolOperation(
  tool: Pick<EngineToolSpec, "effectClass" | "operations"> | undefined,
  args?: Readonly<Record<string, unknown>>,
) {
  const rule = tool?.operations;
  const value = rule && args && Object.hasOwn(args, rule.argument) ? args[rule.argument] : undefined;
  const effectClass = typeof value === "string" && Array.isArray(rule?.pureReads) && rule.pureReads.includes(value)
    ? "pure_read" : tool?.effectClass ?? "external";
  const ownerSerialized = typeof value === "string" && Array.isArray(rule?.ownerSerialized) && rule.ownerSerialized.includes(value);
  return { effectClass, ownerSerialized };
}

export interface ApprovalTicketSpec {
  readonly requestedAtMs?: number;
  readonly requestId: string;
  readonly subject?: string;
  readonly toolName: string;
  readonly toolVersion?: string;
  readonly targetResources: readonly NormalizedResourceKey[];
  readonly effectClass: ToolEffectClass;
  readonly expectedResourceVersion?: string;
  readonly argsDigest: string;
  readonly deadlineMs: number;
  readonly requiresCrossRestartDurability?: boolean;
}

/** A trusted adapter can make a metered single request inside this run. The scope
 * holds no mutable balance and grants no control over any other attempt. */
export interface ModelChargeScope {
  reserve(input: {
    readonly estimatedInputTokens: number;
    readonly effectiveMaxOutputTokens: number;
    readonly minOutputTokens?: number;
    readonly abortSignal?: AbortSignal;
  }): Promise<{
    readonly observer: ModelChargeObserver;
    readonly attemptId: string;
    readonly effectiveMaxOutputTokens: number;
    enter<T>(begin: () => Promise<T>, verify?: () => void): Promise<T>;
    finish(usage?: NormalizedTokenUsage | "undelivered"): Promise<void>;
  }>;
}

export interface PolicyAuthorizationContext {
  /** Lifetime of the current authorization and any inline confirmation, never persisted. */
  readonly abortSignal?: AbortSignal;
  readonly modelCharges?: ModelChargeScope;
  readonly attempt?: ToolAttemptView;
  readonly runId: string;
  readonly callKey: string;
  readonly toolName: string;
  readonly toolVersion?: string;
  readonly effectClass: ToolEffectClass;
  readonly conflictDomain: string;
  readonly targetResources: readonly NormalizedResourceKey[];
  readonly args: Readonly<Record<string, unknown>>;
  readonly argsDigest: string;
  readonly writerEpoch: number;
  readonly expectedResourceVersion?: string;
}

export type PolicyDecision =
  | {
      readonly decision: "allow";
      readonly policyRev: string;
      /** A profile may settle a request immediately. Its scope and expiry still bind the effect. */
      readonly autoApproved?: ApprovalTicketSpec;
      /** Pre-dispatch binding: settle this non-pure_read call then terminate run cleanly. */
      readonly terminateAfterCall?: boolean;
    }
  | {
      readonly decision: "deny";
      readonly reason: string;
      readonly policyRev: string;
    }
  | {
      readonly decision: "require_approval";
      readonly ticket: ApprovalTicketSpec;
      readonly policyRev: string;
      /** A pending approval can also carry a pre-dispatch termination binding. */
      readonly terminateAfterCall?: boolean;
    };

export interface PolicyGate {
  /** Stable identity for externally managed policy, when required on handoff. */
  readonly authorityId?: string;
  readonly policyRev?: () => string;
  /** Pure, synchronous veto over the latest closed calls, including after a queued dispatch. */
  denyStart?(toolName: string, attempt: ToolAttemptView): string | undefined;
  authorize(ctx: PolicyAuthorizationContext): Promise<PolicyDecision> | PolicyDecision;
  reauthorizeOnAcquire?(
    ctx: PolicyAuthorizationContext & { readonly approvedRequestId?: string },
  ): Promise<PolicyDecision> | PolicyDecision;
  revokeTool?(toolName?: string): void;
}

export interface ModelPricingRates {
  readonly inputPerMillionMicros: number;
  readonly cacheReadPerMillionMicros: number;
  readonly cacheWritePerMillionMicros: number;
  readonly outputPerMillionMicros: number;
  readonly reasoningPerMillionMicros?: number;
}

export interface BudgetReservationRequest {
  readonly runId: string;
  readonly attemptId: string;
  readonly estimatedInputTokens: number;
  readonly effectiveMaxOutputTokens: number;
  readonly pricing?: ModelPricingRates;
  readonly pricingKnown: boolean;
  /** Live minimum charge while the payer still holds this quote. In-process
   * payers can consult it directly, even when an adapter drops the observer.
   * A serialized copy is not live. Separate authorities must share an atomic
   * meter or propagate increases and recheck the hold at actual entry. */
  readonly commitment?: { readonly tokens: number; readonly costMicros: number };
  /** Optional explicit micro-dollar reservation (e.g., cost-only detached budget slices). */
  readonly explicitCostMicros?: number;
  /** Optional abort signal so cooperative async budget leases cancel in-flight reserve immediately on run abort/deadline. */
  readonly abortSignal?: AbortSignal;
}

export interface BudgetReservationReceipt {
  readonly granted: boolean;
  readonly reason?: "budget_exceeded" | "cost_upper_bound_unverifiable";
  readonly reservedTokens: number;
  readonly reservedCostMicros?: number;
  /** A larger reading raises this hold without authorizing settlement. */
  readonly observer?: ModelChargeObserver;
  /** A delegated call must also enter the granting run's live authority. */
  readonly enter?: <T>(begin: () => Promise<T>) => Promise<T>;
  /** Optional idempotent per-reservation revocation handle when a request is proven undelivered before leaving host. */
  readonly revoke?: () => Promise<void> | void;
}

export interface BudgetSettlementInput {
  readonly runId: string;
  readonly attemptId: string;
  readonly usage?: NormalizedTokenUsage;
  readonly pricing?: ModelPricingRates;
  /** True when stream failed before terminal usage frame or aborted after delivery. */
  readonly terminalUsageMissing: boolean;
  /** Original quote, before any incomplete reading raised the lower bound. */
  readonly reservedTokens?: number;
  readonly reservedCostMicros?: number;
  /** Absolute deadline fixed when the attempt first became conservative. */
  readonly reconcileDeadlineMs?: number;
}

export interface BudgetSnapshot {
  readonly maxTotalTokens?: number;
  readonly maxCostMicros?: number;
  readonly hardBudget: boolean;
  readonly consumedTokens: number;
  readonly reservedPendingTokens: number;
  readonly consumedCostMicros: number;
  readonly reservedPendingCostMicros: number;
  /** The cost totals are lower bounds. At least one payment or reservation
   * in this scope lacks a verified amount or upper bound. */
  readonly costUnknown?: boolean;
  /** Irrevocably transferred-out tokens via `detachSubRun` (deducted from remaining headroom). */
  readonly transferredOutTokens?: number;
  /** Irrevocably transferred-out cost micros via `detachSubRun` (deducted from remaining headroom). */
  readonly transferredOutCostMicros?: number;
  /** True when any ancestor hard-budget scope in the active foreground lineage is exceeded. */
  readonly ancestorHardBudgetExceeded?: boolean;
  /** An ancestor has a hard cost ceiling and cannot yet prove its balance. */
  readonly ancestorCostUnverifiable?: boolean;
}

export interface BudgetLease {
  /** Stable identity of one external account across clients, engines and journals.
   * Use distinct identities for independent accounts. Without one, reuse the same lease object. */
  readonly authorityId?: string;
  reserve(req: BudgetReservationRequest): Promise<BudgetReservationReceipt> | BudgetReservationReceipt;
  /** Resolve only after accepting the charge. An uncertain acknowledgement
   * can be retried with the same attemptId and must not debit it twice. */
  settle(input: BudgetSettlementInput): Promise<void> | void;
  /**
   * Required idempotent revocation hook (§4.2 3.3): called ONLY when a request is proven
   * undelivered before leaving host (including late-resolving async reservations after deadline/cancel).
   */
  releaseUndelivered(attemptId: string): Promise<void> | void;
  deriveChildLease?(slice: {
    readonly childRunId: string;
    readonly maxTotalTokens?: number;
    readonly maxCostMicros?: number;
  }): BudgetLease;
  /** A complete breakdown of outstanding grants proves which increases are
   * already reflected in the totals. With only totals, unacknowledged growth
   * must still be reserved above the original grants. */
  snapshot(): BudgetSnapshot & {
    /** Effective account total when this handle owns only some of the receipts. */
    readonly committed?: { readonly tokens: number; readonly costMicros: number };
    readonly pendingByAttempt?: Readonly<Record<string, {
      readonly reservedTokens: number;
      readonly reservedCostMicros?: number;
    }>>;
  };
}

export interface GovernancePort {
  readonly policyGate?: PolicyGate;
  readonly budgetLease?: BudgetLease;
}

// ─── ModelPort Contracts ───

export interface ProjectedToolDeclaration {
  readonly name: string;
  readonly description?: string;
  readonly schema: JsonSchemaObject;
  readonly deferLoading?: boolean;
}

export type InlineToolDelta =
  | { readonly action: "add"; readonly tool: ProjectedToolDeclaration }
  | { readonly action: "remove"; readonly name: string };

export interface ProjectedModelMessage {
  /** Structural provenance for adapters rendering the adopted summary in their native format. */
  readonly compactionSummary?: string;
  readonly role: "user" | "assistant";
  readonly blocks: readonly (
    | TextPart
    | MediaPart
    | ReasoningBlock
    | ToolCallItem
    | {
        readonly type: "tool_result";
        readonly toolCallId: string;
        readonly toolName: string;
        readonly content: readonly InputPart[];
        readonly isError: boolean;
      }
  )[];
}

/** An adapter can return its actual send view with the bound. It stays local
 * to this attempt and is returned unchanged to stream, never to the journal. */
export interface PreparedModelInput {
  /** The measured send view may reduce, never exceed, the caller's output cap. */
  readonly maxOutputTokens?: number;
  /** A view with unpriced media still prepares a request, but cannot attest its input cost. */
  readonly tokenUpperBound?: number;
  /** If provided, the measured input remains valid down to this output ceiling. */
  readonly minOutputTokens?: number;
  readonly inputDigest?: string;
  readonly canContinue: boolean;
}

export interface ModelStreamRequest {
  /** A projecting adapter can report a cumulative reading before yielding its frame.
   * This carries no input acknowledgement or permission to act. */
  readonly observeUsage?: (usage: NormalizedTokenUsage) => void;
  readonly preparedInput?: PreparedModelInput;
  readonly priorToolActivity?: ToolActivity;
  readonly runId: string;
  readonly attemptId: string;
  readonly target: ModelTargetDescriptor;
  readonly systemPrompt?: string;
  readonly messages: readonly ProjectedModelMessage[];
  readonly tools: readonly ProjectedToolDeclaration[];
  readonly toolChoice?: "auto" | "none" | "any" | { readonly type: "tool"; readonly name: string };
  readonly maxOutputTokens: number;
  readonly temperature?: number;
  readonly stopSequences?: readonly string[];
  readonly continuationToken?: ContinuationHandle;
  readonly inlineToolDeltas?: readonly InlineToolDelta[];
  readonly abortSignal: AbortSignal;
}

/** Position among *all* response items, independent of the tool-only sourceIndex.
 * Ports without indexed items retain first-observed order. */
export type ModelStreamFrame = { readonly outputIndex?: number } & (
  | {
      readonly type: "turn_start";
      readonly frameSeq?: number;
      readonly responseId?: string;
    }
  | {
      readonly type: "reasoning_start";
      readonly frameSeq?: number;
    }
  | {
      readonly type: "reasoning_delta";
      readonly frameSeq?: number;
      readonly text: string;
    }
  | {
      readonly type: "reasoning_end";
      readonly frameSeq?: number;
      readonly block: ReasoningBlock;
    }
  | {
      readonly type: "text_delta";
      readonly frameSeq?: number;
      readonly text: string;
      readonly refusal?: true;
      readonly blockId?: string;
      readonly phase?: "commentary" | "final_answer";
      readonly itemId?: string;
    }
  | {
      readonly type: "tool_call_start";
      readonly frameSeq?: number;
      readonly sourceIndex: number;
      readonly providerCallId: string;
      readonly name: string;
    }
  | {
      readonly type: "tool_call_delta";
      readonly frameSeq?: number;
      readonly sourceIndex: number;
      readonly providerCallId: string;
      readonly argsFragment: string;
    }
  | {
      readonly type: "tool_call_end";
      readonly release?: "after_turn";
      readonly frameSeq?: number;
      readonly sourceIndex: number;
      readonly providerCallId: string;
    }
  | {
      /** Cumulative progress may increase a hold. Only turn_end may release it. */
      readonly type: "usage";
      readonly frameSeq?: number;
      readonly usage: NormalizedTokenUsage;
    }
  | {
      readonly type: "turn_end";
      readonly frameSeq?: number;
      readonly stopReason:
        | "end_turn"
        | "tool_use"
        | "max_tokens"
        | "stop_sequence"
        | "content_filter"
        | "incomplete";
      readonly usage?: NormalizedTokenUsage;
      readonly responseId?: string;
    }
  | {
      readonly type: "stream_error";
      readonly frameSeq?: number;
      /** Amount observed before interruption, never proof of a complete bill. */
      readonly usage?: NormalizedTokenUsage;
      readonly error: Error;
      readonly status?: number;
      /** Stable classification supplied by the transport, independent of host error types. */
      readonly category?: string;
      readonly retryable?: boolean;
      readonly retryAfterMs?: number;
      readonly contextOverflow?: boolean;
      readonly undelivered?: boolean;
      readonly streamInterrupted?: boolean;
    }
);

export interface ModelPort {
  /** Await host prerequisites before admission. Recheck synchronously at the first pull. */
  beforeStream?(request: ModelStreamRequest): Promise<(() => void) | void>;
  stream(request: ModelStreamRequest): AsyncIterable<ModelStreamFrame>;
  canContinue(prevOrigin: ModelOrigin, nextTarget: ModelTargetDescriptor): boolean;
  normalizeToolSchema?(schema: JsonSchemaObject): JsonSchemaObject;
  /** Verify whether the underlying transport can genuinely encode this media modality on the wire. */
  supportsModality?(
    modality: InputModality,
    media: ContentAddressedMediaRef,
    target: ModelTargetDescriptor,
  ): boolean;
  /** Optional model-exact input token upper bound over the complete frozen request. */
  countInputTokensUpperBound?(
    request: Omit<ModelStreamRequest, "abortSignal" | "preparedInput">,
  ): Promise<number | PreparedModelInput | undefined> | number | PreparedModelInput | undefined;
  /** Optional hook when underlying transport supports verifiable mid-stream steering. */
  steerInFlight?(attemptId: string, parts: readonly InputPart[]): Promise<boolean>;
  /** Optional adapter-owned deterministic toolCallId encoder; validated by SendViewProjector against target length, pattern, and bijection. */
  formatToolCallId?(input: {
    readonly rawId: string;
    readonly attempt: number;
    readonly target: ModelTargetDescriptor;
  }): string | undefined;
}

// ─── JournalPort, ArtifactSpillPort & Events ───

export interface UnconfirmedEffectRecord {
  readonly callKey: string;
  readonly toolName: string;
  readonly effectIdempotencyKey: string;
  readonly targetResources: readonly NormalizedResourceKey[];
  readonly reason: string;
}

export interface UnconsumedInputRecord {
  readonly metadata?: Readonly<Record<string,unknown>>;
  readonly commandId: string;
  readonly seq: number;
  readonly kind: "append_input" | "steer";
  readonly parts: readonly InputPart[];
}

export type RunTerminalStatus =
  | "completed"
  | "cancelled"
  | "limit_exceeded"
  | "failed"
  | "uncertain";

/** Text visible in one assistant turn, in the model's block order. */
export function assistantTurnText(blocks: readonly AssistantBlock[]): string {
  return blocks.flatMap(block => block.type === "text" ? [block.text] : []).join("");
}

export interface RunTerminal {
  readonly runId: string;
  readonly terminalSeq: number;
  readonly version: number;
  readonly status: RunTerminalStatus;
  readonly cancelAccepted: boolean;
  /** Ordered text of the closing response on completion, even if empty.
   * A non-completed run may retain earlier partial output. */
  readonly finalOutputText: string;
  readonly settlements: readonly ToolSettlementItem[];
  readonly unconfirmedEffects: readonly UnconfirmedEffectRecord[];
  readonly unconsumedInputs: readonly UnconsumedInputRecord[];
  readonly usage: NormalizedTokenUsage;
  readonly error?: StructuredEngineError;
  readonly durabilityRequired?: {
    readonly reason: DurabilityRequiredReason;
    readonly callKey?: string;
  };
}

/**
 * Deterministic RunTerminal status priority invariant (§4.2 1.3):
 *   1. non-empty unconfirmedEffects => ALWAYS "uncertain" (preserving actual cancelAccepted);
 *   2. else cancelAccepted => "cancelled";
 *   3. else nominal status ("completed" | "limit_exceeded" | "failed").
 */
export function resolveTerminalStatus(input: {
  readonly unconfirmedEffects: readonly UnconfirmedEffectRecord[];
  readonly cancelAccepted: boolean;
  readonly nominalStatus: "completed" | "limit_exceeded" | "failed";
}): RunTerminalStatus {
  if (input.unconfirmedEffects.length > 0) return "uncertain";
  if (input.cancelAccepted) return "cancelled";
  return input.nominalStatus;
}

export type ProgressEvent =
  | {
      readonly channel: "progress";
      readonly runId: string;
      readonly type: "model_idle_warning";
      readonly timeoutMs: number;
      readonly framesReceived: number;
      readonly idleMs: number;
      readonly progressGap?: boolean;
    }
  | {
      readonly channel: "progress";
      readonly runId: string;
      readonly type: "text_delta";
      readonly blockId: string;
      readonly text: string;
      /** UTF-16 offset in the ordered visible text of this model response. */
      readonly offset?: number;
      readonly progressGap?: boolean;
    }
  | {
      readonly channel: "progress";
      readonly runId: string;
      readonly type: "reasoning_delta";
      readonly text: string;
      readonly redacted?: boolean;
      readonly progressGap?: boolean;
    }
  | {
      readonly channel: "progress";
      readonly runId: string;
      readonly type: "tool_progress";
      readonly callKey: string;
      readonly delta: string;
      readonly progressGap?: boolean;
    };

export type FactEvent =
  | {
      readonly channel: "fact";
      readonly runId: string;
      readonly seq: number;
      readonly version: number;
      readonly type: "run_opened";
      /** Run-local withdrawals already committed when this child joined its foreground tree. */
      readonly inheritedRevocations?: "all" | readonly string[];
      readonly openedAtMs?: number;
      readonly inputId: string;
      readonly initialHistoryLength?: number;
    }
  | {
      readonly channel: "fact";
      readonly runId: string;
      readonly seq: number;
      readonly version: number;
      readonly type: "input_accepted";
      readonly commandId: string;
      readonly kind: "append_input" | "steer";
    }
  | {
      readonly channel: "fact";
      readonly runId: string;
      readonly seq: number;
      readonly version: number;
      readonly type: "steer_absorbed";
      readonly commandId: string;
      readonly seenAtStep: number;
      readonly deliveryMode?: "step_replay" | "native_in_flight";
    }
  | {
      readonly channel: "fact";
      readonly runId: string;
      readonly seq: number;
      readonly version: number;
      readonly type: "cancel_accepted";
      readonly commandId: string;
      readonly cascadeParentRunId?: string;
      readonly reason?: string;
    }
  | {
      readonly channel: "fact";
      readonly runId: string;
      readonly seq: number;
      readonly version: number;
      readonly type: "permission_revoked";
      readonly commandId: string;
      readonly toolName?: string;
      readonly reason?: string;
    }
  | {
      readonly channel: "fact";
      readonly runId: string;
      readonly seq: number;
      readonly version: number;
      readonly type: "tool_dispatched";
      readonly nested?: NestedCallOrigin;
      /** Authorized dispatch, not proof that execution began. */
      readonly args?: Readonly<Record<string, unknown>>;
      readonly atMs?: number;
      readonly providerCallId?: string;
      readonly attemptId?: string;
      readonly foreground?: true;
      /** A read can delegate before its closed turn and step catalog have been recorded. */
      readonly foregroundSnapshot?: FrozenStepToolSnapshot;
      readonly callKey: string;
      readonly dispatchPermit?: string;
      readonly toolName: string;
      readonly isMetaWrapper?: boolean;
      readonly effectClass: ToolEffectClass;
      readonly targetResources: readonly NormalizedResourceKey[];
      readonly writerEpoch: number;
      readonly effectIdempotencyKey: string;
    }
  | {
      readonly channel: "fact";
      readonly runId: string;
      readonly seq: number;
      readonly version: number;
      /** The assistant turn and any tool results are now readable in source order. */
      readonly type: "turn_committed";
      readonly attemptId: string;
      readonly step: number;
    }
  | {
      readonly channel: "fact";
      readonly runId: string;
      readonly seq: number;
      readonly version: number;
      readonly type: "tool_settled";
      readonly atMs?: number;
      readonly settlement: ToolSettlementItem;
    }
  | {
      readonly channel: "fact";
      readonly runId: string;
      readonly seq: number;
      readonly version: number;
      readonly type: "approval_requested";
      readonly ticket: ApprovalTicketSpec;
      /** The actual invocation, including the inspected precondition, for a replacement writer. */
      readonly record?: DurableParkedApprovalRecord;
    }
  | {
      readonly channel: "fact";
      readonly runId: string;
      readonly seq: number;
      readonly version: number;
      readonly type: "run_parked";
      readonly reason: "awaiting_approval" | "awaiting_external_job" | "awaiting_subrun";
      readonly requestIdOrJobId: string;
    }
  | {
      readonly channel: "fact";
      readonly runId: string;
      readonly seq: number;
      readonly version: number;
      readonly type: "budget_updated";
      readonly snapshot: BudgetSnapshot;
      readonly attemptId?: string;
      readonly usageDelta?: NormalizedTokenUsage;
      /** Last completed or explicitly superseded step at this transport outcome. */
      readonly completedStep?: number;
      readonly requiresFullReplay?: boolean;
      readonly retry?: RetryCheckpoint;
    }
  | {
      readonly channel: "fact";
      readonly runId: string;
      readonly seq: number;
      readonly version: number;
      readonly type: "budget_revocation_pending";
      readonly attemptId: string;
      readonly snapshot: BudgetSnapshot;
    }
  | {
      readonly channel: "fact";
      readonly runId: string;
      readonly seq: number;
      readonly version: number;
      readonly type: "budget_revocation_failed";
      readonly attemptId: string;
      readonly error: string;
      readonly snapshot: BudgetSnapshot;
    }
  | {
      readonly channel: "fact";
      readonly runId: string;
      readonly seq: number;
      readonly version: number;
      readonly type: "compaction_adopted";
      readonly checkpoint: CompactionCheckpointItem;
    }
  | {
      readonly channel: "fact";
      readonly runId: string;
      readonly seq: number;
      readonly version: number;
      readonly type: "writer_termination_verified";
      readonly callKey: string;
      readonly dispatchPermit?: string;
      /** Original dispatch_intent record version for a legacy writer without a permit. */
      readonly dispatchVersion?: number;
      readonly jobId?: string;
      readonly evidence: string;
    }
  | {
      readonly channel: "fact";
      readonly runId: string;
      readonly seq: number;
      readonly version: number;
      readonly type: "late_effect_reconciled";
      readonly callKey: string;
      /** Original dispatch identity. The optional receipt retains exactly the key supplied by the executor. */
      readonly effectIdempotencyKey?: string;
      readonly writeReceipt?: ToolWriteReceipt;
      readonly isError?: boolean;
      readonly dispatchPermit?: string;
      /** Original dispatch_intent record version for a legacy writer without a permit. */
      readonly dispatchVersion?: number;
      readonly jobId?: string;
      readonly outcomeSummary: string;
      readonly writerStopped?: boolean;
    }
  | {
      readonly channel: "fact";
      readonly runId: string;
      readonly seq: number;
      readonly version: number;
      readonly type: "subrun_spawned";
      readonly childRunId: string;
      readonly childInputId?: string;
      readonly parentCallKey?: string;
      readonly depth: number;
      readonly contextMode: "isolated" | "fork_prefix";
    }
  | {
      readonly channel: "fact";
      readonly runId: string;
      readonly seq: number;
      readonly version: number;
      readonly type: "subrun_spawn_failed";
      readonly childRunId: string;
      readonly reason: string;
    }
  | {
      readonly channel: "fact";
      readonly runId: string;
      readonly seq: number;
      readonly version: number;
      readonly type: "subrun_detached_from_parent";
      /** Payers debited by the transfer transaction, before any later promotion. */
      readonly debitScopeIds?: readonly string[];
      readonly transferId: string;
      readonly childRunId: string;
      readonly requestDigest?: string;
      readonly transferredTokens?: number;
      readonly transferredCostMicros?: number;
      readonly budgetSliceAttemptId?: string;
    }
  | {
      readonly channel: "fact";
      readonly runId: string;
      readonly seq: number;
      readonly version: number;
      readonly type: "subrun_promoted_to_background";
      readonly transferId: string;
      readonly parentRunId: string;
      readonly controllerId: string;
      readonly requestDigest?: string;
      readonly transferredTokens?: number;
      readonly transferredCostMicros?: number;
      readonly deadlineMs?: number;
      readonly allowedTools?: readonly string[];
      readonly deniedTools?: readonly string[];
      readonly approvalRequiredTools?: readonly string[];
      readonly approvalBounds?: PolicyTerms["approvalBounds"];
      readonly terminateAfterTools?: readonly string[];
      /** Required global authority at the promotion cut. Null denotes an unnamed external gate. */
      readonly retainedAuthorityId?: string | null;
      readonly retainedPolicyEpochs?: Readonly<Record<string, number>>;
      readonly preDetachAttemptIds?: readonly string[];
      /** Transfer IDs observed at this subtree’s promotion cut. Amounts remain on their original payment facts. */
      readonly preDetachTransferIds?: readonly string[];
    }
  | {
      readonly channel: "fact";
      readonly runId: string;
      readonly seq: number;
      readonly version: number;
      readonly type: "run_terminal";
      readonly sealedAtMs?: number;
      readonly terminal: RunTerminal;
    };

export interface ObservedEventEnvelope {
  readonly cursor: number;
  readonly event: FactEvent | ProgressEvent;
}

export interface DurableNestedBatchContinuation {
  readonly batchCallKey: string;
  readonly batchProviderCallId: string;
  readonly batchSourceIndex: number;
  readonly batchToolName: string;
  readonly wrapperTerminateAfterCall?: boolean;
  readonly priorResults: readonly NestedBatchItemResult[];
  readonly remainingCalls: readonly {
    readonly name: string;
    readonly args: Readonly<Record<string, unknown>>;
  }[];
}

export interface DurableParkedApprovalRecord {
  readonly sourceIndex: number;
  readonly callKey: string;
  readonly providerCallId: string;
  readonly toolName: string;
  readonly toolVersion?: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly argsDigest: string;
  readonly effectClass: ToolEffectClass;
  readonly conflictDomain: string;
  readonly targetResources: readonly NormalizedResourceKey[];
  readonly ticket: ApprovalTicketSpec;
  readonly isMetaWrapper?: boolean;
  readonly terminateAfterCall?: boolean;
  readonly nestedBatchContinuation?: DurableNestedBatchContinuation;
}

export interface DurableParkedExternalJobRecord {
  /** Committed owner with a usable cancellation capability. A job id by itself cannot transfer control. */
  readonly controllerEpoch?: number;
  /** Only the bound child journal can complete this wait. */
  readonly foregroundChildId?: string;
  readonly sourceIndex: number;
  readonly callKey: string;
  readonly providerCallId: string;
  readonly toolName: string;
  readonly effectIdempotencyKey: string;
  readonly conflictDomain: string;
  readonly targetResources: readonly NormalizedResourceKey[];
  readonly jobId: string;
  readonly ownerEpoch: number;
  readonly deadlineMs: number;
  readonly finalCommitEpochFenced?: boolean;
  readonly terminateAfterCall?: boolean;
  readonly nestedBatchContinuation?: DurableNestedBatchContinuation;
}

export interface DurableParkedDependentCallRecord {
  readonly sourceIndex: number;
  readonly callKey: string;
  readonly providerCallId: string;
  readonly toolName: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly argsDigest: string;
  readonly effectClass: ToolEffectClass;
  readonly conflictDomain: string;
  readonly targetResources: readonly NormalizedResourceKey[];
  readonly isMetaWrapper?: boolean;
}

export interface FrozenStepToolSnapshot {
  readonly operations?: EngineToolSpec["operations"];
  readonly backgroundJob?: true;
  readonly requiresDurability?: true;
  readonly supportsIdempotentReplay?: true;
  readonly supportsCasPrecondition?: true;
  readonly timeoutMs?: number;
  readonly foreground?: true;
  readonly projectsForegroundResult?: true;
  readonly foregroundPromptDigest?: string;
  readonly maxOutputBytes?: number;
  readonly version?: string;
  readonly effectClass: ToolEffectClass;
  readonly conflictDomain: string;
  readonly schemaDigest: string;
  readonly isMetaTool?: boolean;
  readonly isMetaWrapper?: boolean;
}

export type UsageLimitCode = "budget_exceeded" | "context_overflow";

export interface DurablePendingTerminalAfterTurn {
  readonly reason:
    | "terminate_after_call"
    | "hard_budget_exceeded"
    | UsageLimitCode
    | "convergence_step"
    | "durability_required"
    | "natural_end_turn"
    | "failed_after_turn";
  readonly terminateCallFailed?: boolean;
  readonly errorMessage?: string;
  readonly errorCode?: "journal_error";
  readonly durabilityRequired?: {
    readonly reason: DurabilityRequiredReason;
    readonly callKey?: string;
  };
}

export interface DurableTurnHeader {
  readonly requiresFullReplay?: boolean;
  readonly step: number;
  readonly attemptId: string;
  readonly lastAssistantText: string;
  readonly origin: ModelOrigin;
  readonly stopReason: AssistantTurnItem["stopReason"];
  readonly assistantBlocks: readonly AssistantBlock[];
  readonly usage?: NormalizedTokenUsage;
  readonly continuationToken?: ContinuationHandle;
  readonly isConvergenceStep?: boolean;
  readonly hardBudgetExceededAfterSettle?: boolean;
  readonly stepToolSnapshots?: Readonly<Record<string, FrozenStepToolSnapshot>>;
}

export interface DurableInFlightTurnState extends DurableTurnHeader {
  /** Input sequence at closure when control intervened. Later inputs belong to the next step. */
  readonly closedThroughSeq?: number;
  readonly reconcileDeadlineMs?: number;
  readonly turnText?: string;
  readonly budgetSettled?: boolean;
  readonly mutationsUnlocked: boolean;
  readonly stepToolSnapshots: Readonly<Record<string, FrozenStepToolSnapshot>>;
  readonly invalidCallErrors?: Readonly<Record<string, string>>;
}

export interface DurableParkedRunState extends DurableTurnHeader {
  readonly completedSettlements: readonly ToolSettlementItem[];
  readonly unconfirmedEffects: readonly UnconfirmedEffectRecord[];
  readonly pendingApprovals: readonly DurableParkedApprovalRecord[];
  readonly pendingExternalJobs: readonly DurableParkedExternalJobRecord[];
  readonly deferredCalls: readonly DurableParkedDependentCallRecord[];
}

export interface WriterIdentity {
  readonly dispatchPermit?: string;
  readonly dispatchVersion?: number;
  jobId?: string;
}

/** Current dispatch and the sole possible outstanding predecessor after a recovery attempt. */
export interface WriterStopState extends WriterIdentity {
  readonly dispatchEpoch?: number;
  readonly controllerEpoch?: number;
  recoveryAttemptCount: number;
  writerLiveness: "alive" | "terminated_verified";
  priorWriter?: WriterIdentity;
}

export interface DurableActiveWriterEntry {
  readonly ownerSerialized?: true;
  readonly writerScope?: Readonly<WriterStopState>;
  readonly runId: string;
  readonly callKey: string;
  readonly toolName: string;
  readonly effectIdempotencyKey: string;
  readonly targetResources: readonly NormalizedResourceKey[];
  readonly conflictDomain: string;
  readonly writerEpoch: number;
  readonly jobId?: string;
  readonly deadlineMs?: number;
  readonly finalCommitEpochFenced?: boolean;
}

export interface PersistedBudgetScopeCap {
  readonly scopeId: string;
  /** This scope's own mode. Absent only on records written before per-scope limits. */
  readonly hardBudget?: boolean;
  readonly maxTotalTokens?: number;
  readonly maxCostMicros?: number;
}

export interface PersistedBudgetSpec {
  readonly reconcileWindowMs?: number;
  readonly authorityId?: string;
  readonly hardBudget: boolean;
  readonly maxTotalTokens?: number;
  readonly maxCostMicros?: number;
  readonly externalAuthorityRequired?: boolean;
  /** The paying account's original terms, independent of the engine's subtree limits. */
  readonly externalRoot?: Pick<BudgetSnapshot, "hardBudget" | "maxTotalTokens" | "maxCostMicros">;
  readonly rootLeaseId?: string;
  /** Legacy root projections. New records carry root terms in lineageScopes[0]. */
  readonly rootMaxTotalTokens?: number;
  readonly rootMaxCostMicros?: number;
  /** Older paths used local lease names as keys at every level. */
  readonly scopeKeyVersion?: 2;
  readonly lineageScopes?: readonly PersistedBudgetScopeCap[];
}

/** The maximum effect footprint inherited from a foreground delegation. */
export interface ForegroundScope {
  readonly resources: readonly NormalizedResourceKey[];
  readonly readOnly: boolean;
}

/** One authority can both require certain tools and issue its own tickets.
 * Only external authorities need a path in the ordered delegation tree. */
interface ApprovalBound {
  readonly branch?: readonly (0 | 1)[];
  readonly tools?: readonly string[];
  /** "pending" protects this issuer's unanswered requests. "interactive" requires a human even after an automatic answer. */
  readonly policies: readonly ("pending" | "interactive" | UnattendedApprovalPolicy)[];
}

/** Tool obligations survive every writer; dynamic callbacks still require reattachment. */
export interface PolicyTerms {
  readonly allowedTools?: readonly string[];
  readonly deniedTools?: readonly string[];
  readonly approvalRequiredTools?: readonly string[];
  readonly approvalBounds?: readonly ApprovalBound[];
  readonly terminateAfterTools?: readonly string[];
  readonly policyAuthorityRequired?: boolean;
  readonly policyAuthorityId?: string;
  /** Only a shared binding lets the recorded batch strategy reuse the run's live authority. */
  readonly strategySharesPolicy?: boolean;
}

export interface PersistedRunSpecHeader extends PolicyTerms {
  readonly foregroundScope?: ForegroundScope;
  readonly toolVisibility?: {
    readonly id: string;
    readonly configuration?: Readonly<Record<string, unknown>>;
  };
  readonly contextTransformId?: string;
  /** Snapshot of the transformation allowed to propose actions from a text response. */
  readonly textActionBinding?: string;
  readonly toolIdentities?: Readonly<Record<string, string>>;
  readonly target: Omit<ModelTargetDescriptor, "toolCallIdPattern"> & {
    readonly toolCallIdPatternSource?: string;
    readonly toolCallIdPatternFlags?: string;
  };
  readonly systemPrompt?: string;
  readonly catalogRev?: string;
  readonly maxOutputTokens?: number;
  readonly temperature?: number;
  readonly stopSequences?: readonly string[];
  readonly pricing?: ModelPricingRates;
  readonly pricingKnown?: boolean;
  readonly lossyModalityPolicy?: "reject" | "explicit_unread_placeholder";
  readonly exposeRawReasoningProgress?: boolean;
  readonly initialContext?: Readonly<Record<string, string>>;
  readonly limits?: EngineLimits;
  readonly branchId?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly unattendedPolicy?: UnattendedApprovalPolicy;
  readonly parentRunId?: string;
  readonly subRunDepth?: number;
  readonly autoGrantStrategyMetaTools?: boolean;
  readonly toolVersions?: Readonly<Record<string, string>>;
  readonly budgetSpec?: PersistedBudgetSpec;
}

/** Disposition of an interrupted attempt, retained across a change of writer. */
export interface RetryCheckpoint {
  /** An accepted steering command actually interrupted the stream. */
  readonly preemptedBy?: string;
  /** When no further send is allowed, replay this disposition unchanged. */
  readonly failure?: { readonly nominalStatus: "failed" | "limit_exceeded"; readonly error: StructuredEngineError };
  readonly step: number;
  readonly used: number;
  /** Transient transport retries only. A scheduled delay does not prove a later model contact. */
  readonly backoff?: {
    readonly maxRetries: number;
    readonly maxDelayMs: number;
  } & ({ readonly delayMs: number } | { readonly stopped: "exhausted" | "delay_limit" | "deadline" });
  readonly earliestMs?: number;
  readonly overflow?: boolean;
  readonly repaired?: boolean;
}

export interface PersistedBudgetIntentRecord {
  readonly attemptId: string;
  /** A possible send owns a charge even without an assistant turn.
   * Only conversational attempts carry a step and consume a retry. */
  readonly contact?: "auxiliary" | Pick<RetryCheckpoint, "step" | "used" | "repaired">;
  readonly estimatedInputTokens: number;
  readonly effectiveMaxOutputTokens: number;
  readonly reservedTokens: number;
  /** A verified upper bound. An unpriced partial reading is recorded only as actualCostMicros. */
  readonly reservedCostMicros?: number;
  readonly actualTokens?: number;
  readonly actualCostMicros?: number;
  /** Once reserved, identifies the original reservation. JournalRecord.writerEpoch fences the append. */
  readonly writerEpoch?: number;
  readonly firstVersion?: number;
  /** This reservation was recorded before permission to enter the model was committed. */
  readonly undelivered?: boolean;
  /** Still owed to the external payer, even after local expiry projects status "settled". */
  readonly paymentPending?: true;
  /** Keep the attempt's exact bill independent of transcript retention until acknowledged. */
  readonly paymentBasis?: Pick<BudgetSettlementInput, "usage" | "terminalUsageMissing" | "reservedTokens" | "reservedCostMicros">;
  readonly conservativeSettled?: boolean;
  readonly reconcileDeadlineMs?: number;
  /** Charged the retained upper bound at the deadline, without a final meter reading. */
  readonly usageUnknown?: true;
  readonly status: "pending" | "reserved" | "settled" | "released";
}

export interface JournalRecord {
  readonly version: number;
  readonly writerEpoch: number;
  readonly timestampMs: number;
  readonly entry: (
    | { readonly kind: "compacted_outcome"; readonly fromVersion: number; readonly digest: string }
    | { readonly kind: "release_ephemeral" }
    | { readonly kind: "writer_claim"; readonly claimId: string; readonly previousWriterEpoch?: number;
        readonly maxInputQueueSize?: number; readonly limits?: EngineLimits; readonly runDeadlineAtMs?: number;
        readonly policy?: PolicyTerms }
    | {
        readonly kind: "tool_catalog";
        readonly catalogRev: string;
        readonly toolIdentities: Readonly<Record<string, string>>;
        readonly toolVersions: Readonly<Record<string, string>>;
      }
    | { readonly kind: "canonical"; readonly item: CanonicalItem }
    | { readonly kind: "fact"; readonly event: FactEvent }
    | {
        readonly kind: "dispatch_intent";
        /** The named effect owner provides exclusion for this dispatch. */
        readonly ownerSerialized?: true;
        readonly supportsIdempotentReplay?: boolean;
        readonly executionMode?: EngineToolSpec["executionMode"];
        readonly foreground?: true;
        readonly nested?: NestedCallOrigin;
        readonly callKey: string;
        readonly providerCallId?: string;
        readonly sourceIndex?: number;
        readonly toolName: string;
        readonly toolVersion?: string;
        readonly effectClass?: ToolEffectClass;
        readonly effectIdempotencyKey: string;
        readonly argsDigest: string;
        readonly args?: Readonly<Record<string, unknown>>;
        readonly expectedResourceVersion?: string;
        /** Effective approval after edits and rechecks. The dispatch itself binds the call and targets. */
        readonly approval?: Pick<ApprovalTicketSpec, "requestId" | "subject" | "deadlineMs" | "requiresCrossRestartDurability"> & {
          /** Never use a profile grant as a human decision on replay. */
          readonly automatic?: true;
        };
        readonly dispatchPermit?: string;
        readonly jobId?: string;
        readonly finalCommitEpochFenced?: boolean;
        readonly isMetaWrapper?: boolean;
        readonly terminateAfterCall?: boolean;
        readonly recoveryAttemptCount?: number;
        readonly previousWriterStopped?: true;
        readonly targetResources: readonly NormalizedResourceKey[];
        readonly conflictDomain: string;
        readonly effectOutcome: "pending" | "committed" | "failed" | "uncertain";
        readonly writerLiveness: "alive" | "terminated_verified";
      }
    | {
        readonly kind: "writer_state_update";
        /** Only a non-job return, no invocation, or explicit execution evidence excludes job creation. */
        readonly noExternalJob?: true;
        readonly acceptedJob?: Pick<DurableParkedExternalJobRecord, "ownerEpoch" | "deadlineMs" | "targetResources" | "controllerEpoch">;
        readonly batchPlan?: NestedBatchPlan;
        /** True when legacy leaf calls have only revealed a prefix. */
        readonly incrementalBatchPlan?: true;
        readonly callKey: string;
        readonly jobId?: string;
        readonly effectOutcome?: "pending" | "committed" | "failed" | "uncertain";
        readonly writerLiveness?: "alive" | "terminated_verified";
        readonly finalCommitEpochFenced?: boolean;
        readonly recoveryAttemptCount?: number;
        readonly settledSnapshot?: ToolSettlementItem;
      }
    | {
        readonly kind: "in_flight_turn";
        readonly state: DurableInFlightTurnState | null;
      }
    | {
        readonly kind: "pending_terminal_after_turn";
        readonly state: DurablePendingTerminalAfterTurn | null;
      }
    | {
        readonly kind: "parked_state";
        readonly state: DurableParkedRunState | null;
      }
    | {
        readonly kind: "buffered_notification";
        readonly requestId: string;
        readonly slot?: NotificationSlotTarget;
        readonly commandId?: string;
        readonly payload: Readonly<Record<string, unknown>>;
      }
    | {
        readonly kind: "notification_consumed";
        readonly requestId: string;
        readonly slot?: NotificationSlotTarget;
        readonly commandId?: string;
        /** A hot waiter can lose its writer after the decision but before dispatch or refusal. */
        readonly approval?: {
          readonly callKey: string;
          readonly approved: boolean;
          readonly reason?: string;
          readonly editedArgs?: Readonly<Record<string, unknown>>;
        };
      }
    | {
        readonly kind: "command_receipt";
        readonly commandId: string;
        readonly digest: string;
        readonly receipt: CommandReceipt;
      }
    | (Omit<PersistedBudgetIntentRecord, "firstVersion" | "reservedTokens"> & {
        readonly kind: "budget_intent";
        readonly reservedTokens?: number;
      })
    | {
        readonly kind: "coordination_state";
        /** Read condition for a single-stream reservation in a forwarded memory journal. */
        readonly requireActive?: { readonly runId: string; readonly expectedVersion: number; readonly writerEpoch: number };
        readonly doc: Readonly<Record<string, unknown>>;
      }
  ) & { readonly confirmOutcome?: true };
}

export interface ApprovalWaitOutcome {
  readonly decision: "approved" | "denied" | "expired" | "cancelled";
  readonly reason?: string;
  readonly editedArgs?: Readonly<Record<string, unknown>>;
}

export interface JournalDispatchState extends WriterStopState {
  readonly ownerSerialized?: true;
  readonly supportsIdempotentReplay?: boolean;
  readonly nested?: NestedCallOrigin;
  readonly executionMode?: Extract<JournalRecord["entry"], { kind: "dispatch_intent" }>["executionMode"];
  readonly foreground?: true;
  batchPlan?: NestedBatchPlan;
  incrementalBatchPlan?: true;
  readonly callKey: string;
  readonly providerCallId?: string;
  readonly sourceIndex?: number;
  readonly toolName: string;
  readonly toolVersion?: string;
  readonly effectClass: ToolEffectClass;
  readonly effectIdempotencyKey: string;
  readonly argsDigest: string;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly approval?: Extract<JournalRecord["entry"], { kind: "dispatch_intent" }>["approval"];
  readonly expectedResourceVersion?: string;
  readonly dispatchPermit?: string;
  readonly targetResources: readonly NormalizedResourceKey[];
  readonly conflictDomain: string;
  readonly writerEpoch: number;
  readonly isMetaWrapper?: boolean;
  readonly terminateAfterCall?: boolean;
  jobId?: string;
  noExternalJob?: true;
  acceptedJob?: Extract<JournalRecord["entry"], { kind: "writer_state_update" }>["acceptedJob"];
  effectOutcome: "pending" | "committed" | "failed" | "uncertain";
  finalCommitEpochFenced?: boolean;
  settledSnapshot?: ToolSettlementItem;
}

export interface JournalRecoveryCheckpoint {
  readonly intentStates: Readonly<Record<string, Readonly<JournalDispatchState>>>;
  readonly parkedState: DurableParkedRunState | null;
  readonly consumedNotifications: Readonly<Record<string, boolean>>;
  readonly approvalDecisions?: Readonly<Record<string, ApprovalWaitOutcome>>;
}

export interface JournalRunSnapshot {
  /** Input ordering cut at the most recent model admission. It does not prove remote delivery. */
  readonly modelAdmission?: {
    readonly attemptId: string;
    readonly throughVersion: number;
    /** An append included in the request may still be awaiting delivery proof. */
    readonly appendCommandId?: string;
  };
  /** Requested only for a handoff. Forwarding journals may supply the same data through read(). */
  readonly checkpoint?: JournalRecoveryCheckpoint;
  /** Storage identity from the actual read, preserved by forwarding adapters. */
  readonly authorityId?: string;
  /** Identity is reserved, but no complete opening or recoverable legacy work has been committed. */
  readonly openingPending?: true;
  readonly openPayloadDigest?: string;
  readonly recoveredWriters?: Readonly<Record<string, Readonly<WriterStopState>>>;
  readonly runId: string;
  readonly openInputId?: string;
  readonly version: number;
  readonly writerEpoch: number;
  readonly closed: boolean;
  readonly parked?: boolean;
  /** The current checkpoint only. Historical approval events do not reopen requests. */
  readonly pendingApprovals?: readonly DurableParkedApprovalRecord[];
  readonly cancelAccepted: boolean;
  readonly items: readonly CanonicalItem[];
  readonly facts: readonly FactEvent[];
  readonly terminal?: RunTerminal;
  readonly persistedSpec?: PersistedRunSpecHeader;
  readonly parentRunId?: string;
  readonly detachedTransferIds?: readonly string[];
  readonly runDeadlineAtMs?: number;
  readonly revokedTools?: readonly string[];
  readonly allToolsRevoked?: boolean;
  readonly forbiddenEffectKeys?: readonly string[];
  readonly budgetIntents?: Readonly<Record<string, PersistedBudgetIntentRecord>>;
  readonly historicalJobCallKeys?: Readonly<Record<string, readonly string[]>>;
  readonly bufferedNotifications?: Readonly<
    Record<
      string,
      {
        readonly commandId?: string;
        readonly payload: Readonly<Record<string, unknown>>;
        readonly version?: number;
      }
    >
  >;
  readonly notificationSlotByCommandId?: Readonly<Record<string, string>>;
  readonly inFlightTurn?: DurableInFlightTurnState | null;
  readonly pendingTerminalAfterTurn?: DurablePendingTerminalAfterTurn | null;
  readonly coordinationState?: Readonly<Record<string, unknown>>;
}

export type ExecutionStartRequest = {
  readonly runId: string; readonly writerEpoch: number;
  readonly deadlineAtMs?: number;
  readonly approvalDeadlineMs?: number;
} & ({
  readonly kind: "model";
  /** The paying attempt. Only an inputVersion marks an initial conversational pull. */
  readonly attemptId?: string;
  readonly appendCommandId?: string;
  /** Refuse with steer_pending if a steer was accepted after this inbox snapshot. */
  readonly inputVersion?: number;
} | {
  readonly kind: "tool"; readonly toolName: string; readonly effectClass?: ToolEffectClass;
  /** Foreground bindings used to recheck an ancestor's dynamic authority. */
  readonly parentEpochs?: Readonly<Record<string, number>>;
  readonly strategyTool?: true;
  readonly callKey?: string; readonly dispatchPermit?: string;
});
/** Forward the root row protected by this start so the driver can account for
 * charges made by the same lease outside this journal without counting mirrors. */
export type AdmitStart = (request: ExecutionStartRequest,
  begin: (deadlineAtMs?: number, account?: JournalRunSnapshot["coordinationState"]) => void) => void | Promise<void>;
export class ExecutionStartRefusedError extends Error {
  override readonly name = "ExecutionStartRefusedError";
  static unavailable(): ExecutionStartRefusedError {
    return new ExecutionStartRefusedError("start_authority_unavailable", "denied", "The journal cannot serialize execution startup with control commits.");
  }
  get code(): EngineErrorCode {
    if (this.reason === "start_authority_unavailable") return "start_authority_unavailable";
    return "execution_start_refused";
  }
  readonly effectNotStarted = true;
  readonly writerStopped = true;
  readonly noExternalJob = true;
  constructor(readonly reason: string, readonly status: "denied" | "cancelled", message: string) { super(message); }
}

/** Strings are always user run IDs. Coordination records occupy a separate storage namespace. */
export type JournalAddress = string | { readonly coordinationId: string };

export function journalAddressKey(address: JournalAddress): string {
  return typeof address === "string" ? "run:" + address : "coord:" + address.coordinationId;
}

export function journalAddressId(address: JournalAddress): string {
  return typeof address === "string" ? address : address.coordinationId;
}

export interface JournalTransactionOperation {
  readonly runId: JournalAddress;
  /** -1 requires the address to be absent. An empty operation then only checks that condition. */
  readonly expectedVersion: number;
  readonly writerEpoch: number;
  readonly entries: readonly JournalRecord["entry"][];
  readonly create?: {
    readonly inputId: string;
    readonly payloadDigest: string;
    readonly persistedSpec?: PersistedRunSpecHeader;
  };
}

/** The canonical history, original user input and initial context committed when an engine run becomes ready. */
export type RunOpeningEntry =
  | Extract<JournalRecord["entry"], { kind: "canonical" }>
  | { readonly kind: "fact"; readonly event: Extract<FactEvent, { type: "run_opened" }> };

export interface JournalPort {
  /** Required for model requests and tool execution. Check current controls and call begin synchronously in the same
   * authority as control commits. For recovery, retain the model admission cut
   * before releasing that authority. Never await the external result. */
  admitStart?: AdmitStart;
  /** Test actual target conflicts and ancestor capacity together. Return an idempotent release
   * or undefined to wait outside the transaction. A grant never replaces admitStart. */
  tryAcquireExecutionSlot?(request: Extract<ExecutionStartRequest, { kind: "tool" }> & {
    readonly callKey: string;
    readonly resources?: {
      readonly keys: readonly NormalizedResourceKey[];
      readonly mode: "read" | "write";
      readonly conflictDomain: string;
      /** Ephemeral execution identity. Nested waits may also depend on local-only locks. */
      readonly segmentId?: string;
      readonly waiting?: {
        readonly localBlockers?: () => readonly string[];
        readonly register: (release: () => Promise<void>) => void;
      };
      /** Ordinary nested calls borrow only their executing parent's capacity. */
      readonly parentCallKey?: string;
      /** A command still controlled by this scheduler has not yet entered
       * its effect. Any held physical segment still participates in exclusion. */
      readonly ownsPendingStart?: (callKey: string) => boolean;
      /** Only a replay may use its own recorded writer's targets. */
      readonly replay?: { readonly writerEpoch: number; readonly effectIdempotencyKey: string };
    };
  }): Promise<(() => Promise<void>) | undefined>;
  readonly isDurable: boolean;
  readonly authorityId?: string;
  openRun(input: {
    /** Local preconditions only. Never persisted in the opening payload. */
    readonly expectedAuthorityId?: string;
    readonly localLockId?: string;
    /** Short-lived run() identity. Retirement follows the terminal consumers across writer claims. */
    readonly ephemeral?: boolean;
    readonly runId: JournalAddress;
    readonly inputId: string;
    readonly payloadDigest: string;
    readonly writerEpoch: number;
    readonly initialEntries?: readonly RunOpeningEntry[];
    readonly persistedSpec?: PersistedRunSpecHeader;
  }): Promise<{ readonly authorityId?: string; readonly created: boolean; readonly version: number; readonly writerEpoch: number; readonly initialEntriesCommitted?: true }>;
  append(
    runId: JournalAddress,
    expectedVersion: number,
    writerEpoch: number,
    entries: readonly JournalRecord["entry"][],
  ): Promise<{
    readonly version: number;
    /** Actual result of a release_ephemeral request. */
    readonly released?: boolean;
  }>;
  commitMultiRun?(ops: readonly JournalTransactionOperation[]): Promise<void>;
  claimRun?(
    runId: string,
    requestedWriterEpoch?: number,
    claimId?: string,
    maxInputQueueSize?: number,
  ): Promise<{ readonly authorityId?: string; readonly version: number; readonly writerEpoch: number; readonly closed: boolean }>;
  getCurrentWriterEpoch?(runId: string): Promise<number | undefined> | number | undefined;
  getCommandReceipt?(
    runId: string,
    commandId: string,
  ):
    | Promise<{ readonly digest: string; readonly receipt: CommandReceipt } | undefined>
    | { readonly digest: string; readonly receipt: CommandReceipt }
    | undefined;
  claimDispatchPermit?(input: {
    readonly runId: string;
    readonly callKey?: string;
    readonly writerEpoch: number;
    readonly dispatchPermit: string;
  }): Promise<void> | void;
  scanRunnable?(
    nowMs: number,
    cursor?: number,
  ): Promise<{ readonly runIds: readonly string[]; readonly nextCursor?: number }>;
  listUnverifiedWritersInDomain?(
    conflictDomain: string,
  ): Promise<readonly DurableActiveWriterEntry[]>;
  isWriterVerifiedTerminated?(
    runId: string,
    callKey: string,
    jobId?: string,
  ): Promise<boolean>;
  peekRunVersionHint?(runId: string): Promise<number | undefined>;
  compactRun?(
    runId: string,
    upToVersion?: number,
  ): Promise<{ readonly compactedThroughVersion: number }>;
  read(runId: JournalAddress, fromVersion?: number): Promise<readonly JournalRecord[]>;
  snapshot(runId: JournalAddress, options?: { readonly checkpoint?: boolean }): Promise<JournalRunSnapshot | undefined>;
}

export interface ArtifactSpillStreamWriter {
  write(chunk: Uint8Array): Promise<void> | void;
  abort?(): Promise<void> | void;
  finish(meta: {
    readonly totalBytes: number;
    readonly sha256: string;
    readonly inlineBytes: number;
  }): Promise<ArtifactSpillRef>;
}

export interface ArtifactSpillPort {
  writeSpill(input: {
    readonly chunks: readonly Uint8Array[];
    readonly totalBytes: number;
    readonly sha256: string;
  }): Promise<ArtifactSpillRef>;
  openSpillStream?(): Promise<ArtifactSpillStreamWriter> | ArtifactSpillStreamWriter;
  readPage(spillId: string, offset: number, limit: number): Promise<Uint8Array>;
}

// ─── Detachable Strategy Ports ───

export interface ToolVisibilityPlan {
  readonly catalogRev: string;
  readonly visibleTools: readonly ProjectedToolDeclaration[];
  readonly inlineToolDeltas?: readonly InlineToolDelta[];
  /** Extra synthetic tools executed by the strategy itself. */
  readonly metaTools?: readonly EngineToolSpec[];
}

export interface ToolVisibilityStrategy {
  /** Optional restriction. It cannot widen the run's own permissions. */
  readonly policyGate?: PolicyGate;
  discoveredToolNamesFromSettlement?(settlement: ToolSettlementItem): readonly string[];
  readonly id: string;
  onRunClosed?(ctx: { readonly runId: string; readonly scopeId?: string }): void;
  planVisibleTools(ctx: {
    /** Unique to this projection lifetime, including across same-name journals. */
    readonly scopeId?: string;
    readonly runId?: string;
    readonly step: number;
    readonly target: ModelTargetDescriptor;
    readonly catalog: readonly EngineToolSpec[];
    readonly catalogRev: string;
    readonly previousCatalogRev?: string;
    readonly discoveredToolNames: ReadonlySet<string>;
  }): ToolVisibilityPlan;
}

export interface ContextTransformContext {
  readonly abortSignal?: AbortSignal;
  readonly modelCharges?: ModelChargeScope;
  readonly scopeId?: string;
  readonly runId?: string;
  readonly step: number;
  readonly branchId: string;
  readonly basePrefixDigest?: string;
  readonly target: ModelTargetDescriptor;
  readonly items: readonly CanonicalItem[];
  readonly policyRev: string;
  readonly estimatedInputTokens: number;
  readonly contextWindow?: number;
}

export interface ContextTransformResult {
  readonly extraContextDeltas?: readonly { readonly key: string; readonly value: string }[];
  readonly compactionCandidate?: {
    readonly branchId: string;
    readonly basePrefixDigest: string;
    readonly modelOriginKey: string;
    readonly policyRev: string;
    readonly cutBeforeSeq: number;
    readonly summaryText: string;
  };
  readonly repairedToolProposals?: readonly {
    readonly name: string;
    readonly args: Readonly<Record<string, unknown>>;
  }[];
  readonly warnings?: readonly string[];
}

export type StepItems = Omit<ContextTransformContext, "estimatedInputTokens" | "basePrefixDigest">;

export interface ContextTransformPort {
  /** Items-only alternative to beforeModelStep. A full preview hook takes precedence if supplied. */
  beforeProjection?(ctx: StepItems): Promise<ContextTransformResult | void> | ContextTransformResult | void;
  readonly id: string;
  /** After the turn is durable, outside the control lock, before the atomic inbox check. */
  beforeNaturalClose?(ctx: Pick<ContextTransformContext, "runId" | "step" | "items">): Promise<void> | void;
  beforeModelStep?(ctx: ContextTransformContext): Promise<ContextTransformResult | void> | ContextTransformResult | void;
  /** Activates only the candidate that crossed the committed adoption boundary. */
  onCompactionAdopted?(checkpoint: CompactionCheckpointItem): Promise<void> | void;
  onContextOverflow?(ctx: ContextTransformContext): Promise<ContextTransformResult["compactionCandidate"] | undefined>;
  afterTextOnlyTurn?(ctx: {
    readonly step: number;
    readonly text: string;
    readonly target: ModelTargetDescriptor;
    readonly allowedToolNames: ReadonlySet<string>;
  }): Promise<ContextTransformResult["repairedToolProposals"] | undefined> | ContextTransformResult["repairedToolProposals"] | undefined;
  /** Optional cleanup hook called when a run seals its terminal so branch/run scoped speculative buffers are reclaimed. */
  onRunClosed?(ctx: { readonly runId: string; readonly branchId: string; readonly scopeId?: string }): void;
}

// ─── Engine Control Surface & Run Specification ───

export interface EngineLimits {
  /** Stop after reported input (including cache reads and writes) exceeds this in one attempt. */
  readonly softMaxInputTokensPerAttempt?: number;
  /** Run-local reported input + output. Does not reserve or constrain the first request. */
  readonly softMaxTotalTokens?: number;
  /** Silence while waiting for a model frame. Zero explicitly disables the idle timeout. */
  readonly modelIdleTimeoutMs?: number;
  /** Per attempt, before coalescing progress or retaining a turn. */
  readonly maxModelStreamBytes?: number;
  readonly maxModelStreamFrames?: number;
  readonly maxSteps?: number;
  readonly maxModelRetriesPerStep?: number;
  /** Maximum concurrently executing tools in this foreground subtree (root default: 4). */
  readonly maxConcurrentTools?: number;
  readonly maxInputQueueSize?: number;
  readonly maxProgressBufferSize?: number;
  readonly maxProgressEventBytes?: number;
  readonly maxProgressBufferBytes?: number;
  readonly deadlineMs?: number;
  readonly retryBaseDelayMs?: number;
  readonly retryMaxDelayMs?: number;
  /** Bounded grace window (ms) after model stream end to await an in-flight native steerInFlight ack before falling back. */
  readonly steerHandoffGraceMs?: number;
  /** Bounded grace window (ms) for foreground revocation of an undelivered budget reservation before sealing RunTerminal (clamped by remaining deadline). */
  readonly budgetRevocationGraceMs?: number;
  /** Maximum nested sub-run depth (library default: 2). */
  readonly maxSubRunDepth?: number;
  /** Maximum active foreground sub-runs per parent run (library default: 4). */
  readonly maxActiveSubRuns?: number;
}

export type UnattendedApprovalPolicy =
  | {
      readonly mode: "auto_deny";
      readonly reason?: string;
    }
  | {
      readonly mode: "park_for_assignee";
      readonly assignee: string;
      readonly maxApprovalWaitMs: number;
    }
  | {
      readonly mode: "narrow_allow_within_profile";
      /** An inherited human approval requirement survives a narrower tool profile. */
      readonly approval?: "interactive" | { readonly assignee: string; readonly maxApprovalWaitMs: number };
      /** Tool names eligible to convert `require_approval` into `allow` (NEVER overrides an explicit `deny`). */
      readonly allowedTools: readonly string[];
    };

export interface EngineRunSpec {
  /** Local progress only. Warn once per idle interval at this fraction of the timeout, in (0, 1). */
  readonly modelIdleWarnThresholdRatio?: number;
  readonly foregroundScope?: ForegroundScope;
  readonly target: ModelTargetDescriptor;
  readonly systemPrompt?: string;
  readonly input: string | readonly InputPart[];
  readonly tools?: readonly EngineToolSpec[];
  readonly catalogRev?: string;
  readonly maxOutputTokens?: number;
  readonly temperature?: number;
  readonly stopSequences?: readonly string[];
  readonly pricing?: ModelPricingRates;
  readonly pricingKnown?: boolean;
  readonly lossyModalityPolicy?: "reject" | "explicit_unread_placeholder";
  /** Default false (§4.2 1.3): never leak raw private reasoning deltas on ordinary observe() unless explicitly enabled. */
  readonly exposeRawReasoningProgress?: boolean;
  readonly initialContext?: Readonly<Record<string, string>>;
  readonly limits?: EngineLimits;
  readonly governance?: GovernancePort;
  readonly toolVisibilityStrategy?: ToolVisibilityStrategy;
  readonly contextTransform?: ContextTransformPort;
  readonly branchId?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly unattendedPolicy?: UnattendedApprovalPolicy;
  readonly parentRunId?: string;
  readonly subRunDepth?: number;
  /** Optional frozen read-only initial history items (used by `fork_prefix` sub-runs). */
  readonly initialHistoryItems?: readonly CanonicalItem[];
}

export interface SubRunSpec {
  readonly runId: string;
  /** Verified rates for this child's target. Parent rates apply only to the same model origin. */
  readonly pricing?: ModelPricingRates;
  readonly input: string | readonly InputPart[];
  readonly target?: ModelTargetDescriptor;
  readonly systemPrompt?: string;
  readonly tools?: readonly EngineToolSpec[];
  readonly allowedTools?: readonly string[];
  readonly policyGate?: PolicyGate;
  readonly budgetSlice?: {
    readonly maxTotalTokens?: number;
    readonly maxCostMicros?: number;
  };
  readonly contextMode?: "isolated" | "fork_prefix";
  readonly allowForkPrefix?: boolean;
  readonly limits?: EngineLimits;
  readonly unattendedPolicy?: UnattendedApprovalPolicy;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface DetachSubRunRequest {
  readonly transferId: string;
  readonly parentRunId: string;
  readonly childRunId: string;
  readonly controllerId: string;
  readonly targetJournal?: JournalPort;
  readonly targetAuthorityId?: string;
  readonly backgroundLimits?: {
    readonly deadlineMs?: number;
    readonly maxTotalTokens?: number;
    readonly maxCostMicros?: number;
    readonly allowedTools?: readonly string[];
  };
}

export interface DetachSubRunReceipt {
  readonly transferId: string;
  readonly parentRunId: string;
  readonly childRunId: string;
  readonly detached: boolean;
  readonly reason?:
    | "parent_cancelled"
    | "parent_closed"
    | "child_terminal"
    | "not_foreground_child"
    | "already_detached"
    | "budget_exceeded";
  readonly controllerId?: string;
  readonly transferredTokens?: number;
  readonly transferredCostMicros?: number;
  readonly parentVersion?: number;
  readonly childVersion?: number;
}

export interface ResumeRunOptions {
  /** An original authority holding its exclusive executor lease may reclaim
   * only a matching opening and its committed foreground descendants. */
  readonly reconnect?: { readonly inputId: string; readonly cancelOnly?: boolean };
  /** Applies to a new driver; an attached live driver keeps its current observation settings. */
  readonly modelIdleWarnThresholdRatio?: number;
  readonly writerEpoch?: number;
  /** Rebinds implementations and outstanding effects. Versioned catalogs never gain entries through binding. */
  readonly tools?: readonly EngineToolSpec[];
  readonly governance?: GovernancePort;
  readonly toolVisibilityStrategy?: ToolVisibilityStrategy;
  readonly contextTransform?: ContextTransformPort;
  readonly limits?: EngineLimits;
}

export type EngineCommand =
  | {
      readonly type: "append_input";
      readonly parts: readonly InputPart[];
      readonly metadata?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly type: "steer";
      readonly parts: readonly InputPart[];
      readonly metadata?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly type: "cancel";
      readonly reason?: string;
    }
  | {
      readonly type: "revoke_permission";
      readonly toolName?: string;
      readonly reason?: string;
    }
  | {
      readonly type: "approval_decision";
      readonly requestId: string;
      readonly approved: boolean;
      readonly reason?: string;
      /** Complete replacement JSON object. Invalid data rejects the command before consuming the approval. */
      readonly editedArgs?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly type: "external_job_result";
      readonly jobId: string;
      readonly callKey?: string;
      readonly outcome: ToolCompletedOutcome;
      readonly writerStopped?: boolean;
    }
  | {
      readonly type: "late_reconciliation_receipt";
      readonly callKey: string;
      readonly dispatchPermit?: string;
      /** Original dispatch_intent record version for a legacy writer without a permit. */
      readonly dispatchVersion?: number;
      readonly jobId?: string;
      readonly outcomeSummary: string;
      readonly writerStopped?: boolean;
    }
  | {
      readonly type: "writer_termination_proof";
      readonly callKey: string;
      readonly dispatchPermit?: string;
      /** Original dispatch_intent record version for a legacy writer without a permit. */
      readonly dispatchVersion?: number;
      readonly jobId?: string;
      readonly evidence: string;
    };

export interface CommandReceipt {
  readonly runId: string;
  readonly commandId: string;
  readonly status: "accepted_in_run" | "run_closed" | "consumed" | "sealed_unconsumed";
  readonly acceptedSeq?: number;
  readonly seenAtStep?: number;
  readonly deliveryMode?: "step_replay" | "native_in_flight" | "append";
  readonly terminalSeq?: number;
}

export interface RunHandle {
  readonly runId: string;
  readonly inputId: string;
  readonly created: boolean;
  readonly waitForTerminal: () => Promise<RunTerminal>;
  readonly getSnapshot: () => Promise<JournalRunSnapshot | undefined>;
}

export interface EngineControlSurface {
  open(runId: string, spec: EngineRunSpec, inputId: string): Promise<RunHandle>;
  run(spec: EngineRunSpec): Promise<RunTerminal>;
  submit(
    handleOrRunId: RunHandle | string,
    commandId: string,
    command: EngineCommand,
  ): Promise<CommandReceipt>;
  resume(
    runId: string,
    claimOpts?: ResumeRunOptions,
  ): Promise<RunHandle>;
  scanRunnable(
    nowMs?: number,
    cursor?: number,
  ): Promise<{ readonly runIds: readonly string[]; readonly nextCursor?: number }>;
  observe(
    handleOrRunId: RunHandle | string,
    cursor?: number,
  ): AsyncIterable<ObservedEventEnvelope>;
  /** Replaces the live catalog immediately. Await the returned write before handing a shared run to another engine. */
  updateToolCatalog?(
    runId: string,
    tools: readonly EngineToolSpec[],
    catalogRev: string,
  ): void | Promise<void>;
  spawnSubRun?(
    parentRunId: string,
    spec: SubRunSpec,
    inputId: string,
  ): Promise<RunHandle>;
  detachSubRun?(req: DetachSubRunRequest): Promise<DetachSubRunReceipt>;
  /** Diagnostic count of active in-memory run driver loops (drops to 0 when durable runs park). */
  getActiveDriverCount?(): number;
}
