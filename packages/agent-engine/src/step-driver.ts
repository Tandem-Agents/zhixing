import { UnconfirmedJournalAppend, JournalOperationFailure, openingInputIndex } from "./journal-state-reducer.js";
import { computeFrozenToolSnapshot, dispatchEntries } from "./tool-invocation-pipeline.js";
import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { toolAttemptId } from "./call-identity.js";
import {
  prepareAndReserveAttemptBudget,
  reconcileAttempts,
  settleAttemptBudgetAfterStream,
  withContactDeadline,
} from "./attempt-budget.js";
import type { SharedBudgetLineageCoordinator } from "./budget-lineage.js";
import type { UnmaterializedCheckpointRef } from "./checkpoint-driver.js";
import { applyUsageLimit, assistantItem, decideTurn, finishCalls, pairedTurnEntries, completionEntries, recordToolOutcome, turnFailure, parkedTurn, unlockTurn, type TurnProgress } from "./turn.js";
import { ExternalStateInvalidatedTerminalError } from "./commit-channel.js";
import {
  type RetryCheckpoint,
  CapabilityMismatchError,
  ExecutionStartRefusedError,
  DurabilityRequiredError,
  StaleWriterEpochError,
  addNormalizedUsage,
  assistantTurnText,
  pickModelOrigin,
  type ApprovalTicketSpec,
  type ApprovalWaitOutcome,
  type ArtifactSpillPort,
  type AssistantTurnItem,
  type CanonicalItem,
  type CompactionCheckpointItem,
  type ContextDeltaItem,
  type ContextTransformResult,
  type DurableInFlightTurnState,
  type DurableParkedRunState,
  type DurablePendingTerminalAfterTurn,
  type EngineRunSpec,
  type EngineToolSpec,
  type FactEvent,
  type UsageLimitCode,
  type ForegroundPort,
  type FrozenStepToolSnapshot,
  type JournalPort,
  type JournalRecord,
  type ModelPort,
  type ProjectedToolDeclaration,
  type RunTerminal,
  type ToolSettlementItem,
  type ToolVisibilityPlan,
} from "./contracts.js";
import type {
  ActiveRunContext,
  DurableControlPlane,
  ParkedRunWaiter,
  SealTerminalParams,
} from "./durable-control-plane.js";
import { deepCloneAndFreeze, type MemoryJournal } from "./memory-journal.js";
import {
  computeCompactionBasePrefixDigest,
  computeContinuationPrefixDigest,
  computeFrozenRequestUpperBoundTokens,
  computeModelOriginKey,
  estimateProjectedRequestTokens,
  measuredInputTokens,
  measuredOutputLimit,
  requestContainsMediaParts,
  type ProjectedSendView,
} from "./projector.js";
import {
  type DurableRecoveryOrchestrator,
  type ReconstructedRunState,
} from "./recovery-orchestrator.js";
import { decideAttempt } from "./attempt-state.js";
import { computeRetryDelayMs, isHardBudgetExceeded, sleepAbortable } from "./retry-and-budget.js";
import type { CommandReceiptStore, QueuedInput } from "./run-inbox.js";
import type { RunTreeCoordinator } from "./run-tree.js";
import { priorToolActivity } from "./attempt-actions.js";
import { jobInspector } from "./job-actions.js";
import { CausalToolScheduler } from "./scheduler.js";
import {
  canonicalJsonStringify,
  normalizeJsonSchemaDeterministically,
} from "./schema-validator.js";
import { consumeModelAttemptStream, racePromiseWithAbortSignal, readWhileActive } from "./stream-consumer.js";

import { RUN_LIMITS, scheduleDeadline, usageLimit } from "./run-limits.js";
import { isDirectMemoryJournal } from "./memory-journal.js";
import { releaseProjection } from "./strategy-binding.js";
import { stepPolicy, verifiedPricing } from "./run-spec.js";

const MAX_TRANSIENT_SEAL_RETRIES = 2;

// A policy port may be stateless. Journal revocations still narrow the
// projection even if the port cannot supply or advance its own revision.
function projectionPolicyRev(ctx: ActiveRunContext): string {
  return JSON.stringify([ctx.policyGate.policyRev?.() ?? null, ctx.allToolsRevoked, [...ctx.revokedTools].sort()]);
}

function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export function ingestDiscoveredToolsFromSettlement(
  settlement: ToolSettlementItem,
  discovered: Set<string>,
  strategy?: EngineRunSpec["toolVisibilityStrategy"],
): void {
  for (const name of strategy?.discoveredToolNamesFromSettlement?.(settlement) ?? []) discovered.add(name);
}

export interface RunStepDriverDeps {
  readonly foreground: ForegroundPort;
  readonly modelPort: ModelPort;
  readonly journal: JournalPort;
  readonly ownedMemoryJournal?: MemoryJournal;
  readonly spillPort?: ArtifactSpillPort;
  readonly sharedJournal: boolean;
  readonly activeRuns: Map<string, ActiveRunContext>;
  readonly parkedWaiters: Map<string, ParkedRunWaiter>;
  readonly activeDrivers: Set<ActiveRunContext>;
  readonly receipts: CommandReceiptStore;
  readonly budgetCoordinator: SharedBudgetLineageCoordinator;
  readonly runTree: RunTreeCoordinator | undefined;
  readonly recoveryOrchestrator: DurableRecoveryOrchestrator;
  readonly durableControlPlane: DurableControlPlane;
  readonly withRunControlLock: <T>(runId: string, fn: () => Promise<T>) => Promise<T>;
  readonly commitJournal: (
    ctx: ActiveRunContext,
    entries: readonly JournalRecord["entry"][],
    options?: { readonly validateAdmission?: () => void },
  ) => Promise<number>;
  readonly isRunAborted: (ctx: ActiveRunContext) => boolean;
  readonly notifyCancelPendingWaiters: (ctx: ActiveRunContext) => void;
  readonly waitWhileCancelPending: (ctx: ActiveRunContext) => Promise<void>;
  readonly tryBufferedApproval: (ctx: ActiveRunContext, ticket: ApprovalTicketSpec, signal: AbortSignal) => Promise<ApprovalWaitOutcome | undefined>;
  readonly waitForApprovalDecision: (
    ctx: ActiveRunContext,
    ticket: ApprovalTicketSpec,
    signal: AbortSignal,
  ) => Promise<ApprovalWaitOutcome>;
  readonly sealAndCloseTerminalLocked: (
    ctx: ActiveRunContext,
    params: SealTerminalParams,
    opts?: { readonly irrevocable?: boolean },
  ) => Promise<RunTerminal>;
  readonly teardownForegroundChildren: (ctx: ActiveRunContext, reason: string) => Promise<void>;
  readonly sealIrrevocableTerminal: (
    ctx: ActiveRunContext,
    params: SealTerminalParams,
  ) => Promise<RunTerminal>;
}

export function createRunStepDriver(deps: RunStepDriverDeps): {
  readonly executeRunLoop: (
    ctx: ActiveRunContext,
    resumedFrom?: ReconstructedRunState,
    reconnectChildren?: () => Promise<void>,
  ) => Promise<void>;
} {
  const {
    modelPort,
    journal,
    spillPort,
    sharedJournal,
    activeRuns,
    parkedWaiters,
    activeDrivers,
    receipts,
    durableControlPlane,
    withRunControlLock,
    commitJournal,
    isRunAborted,
    notifyCancelPendingWaiters,
    waitWhileCancelPending,
    tryBufferedApproval,
    waitForApprovalDecision,
    sealAndCloseTerminalLocked,
    teardownForegroundChildren,
    sealIrrevocableTerminal,
  } = deps;

  const appendContextDeltaIfChanged = async (
    ctx: ActiveRunContext,
    key: string,
    value: string,
  ): Promise<void> => {
    if (ctx.trackedContextValues.get(key) === value) return;
    const deltaItem: ContextDeltaItem = {
      kind: "context_delta",
      seq: ctx.commitChannel.nextSeq(),
      key,
      value,
      digest: sha256Hex(`${key}=${value}`),
    };
    await commitJournal(ctx, [{ kind: "canonical", item: deltaItem }]);
    ctx.trackedContextValues.set(key, value);
  };

  const commitTurnAndSettlements = async (
    ctx: ActiveRunContext,
    turn: import("./contracts.js").DurableTurnHeader,
    rawSettlements: readonly ToolSettlementItem[],
    prefixEntries: readonly JournalRecord["entry"][],
    pending: DurablePendingTerminalAfterTurn | undefined,
    consumed: () => void,
  ): Promise<void> => {
    const committedSettlements: ToolSettlementItem[] = [];
    const entries: JournalRecord["entry"][] = [
      ...prefixEntries,
      ...(sharedJournal && pending ? [{ kind: "pending_terminal_after_turn" as const, state: pending }] : []),
      ...pairedTurnEntries(turn, rawSettlements, ctx.commitChannel.nextSeq(1 + rawSettlements.length)),
    ];
    if (rawSettlements.length) entries.push({ kind: "fact", event: {
      channel: "fact", runId: ctx.runId, seq: ctx.commitChannel.nextSeq(), version: 0,
      type: "turn_committed", step: turn.step, attemptId: turn.attemptId,
    } });
    await ctx.commitChannel.commitKnownOutcome(completionEntries(ctx, entries), {
      onCanonical: (item) => {
        const frozen = deepCloneAndFreeze(item);
        ctx.items.push(frozen);
        if (frozen.kind === "tool_settlement") {
          committedSettlements.push(frozen);
        }
      },
      onCommitted: () => {
        ctx.settlements.push(...committedSettlements);
        consumed();
      },
    });
  };

  const tryAdoptCompaction = async (
    ctx: ActiveRunContext,
    candidate: NonNullable<ContextTransformResult["compactionCandidate"]>,
    policyRev: string,
    effectiveMaxOutputTokens: number,
    adoptionCtx: {
      readonly visibilityPlan: ToolVisibilityPlan;
      readonly stagedUserItems: readonly CanonicalItem[];
      readonly isConvergenceStep: boolean;
    },
  ): Promise<boolean> => {
    // Canonical items are immutable and append-only during a step.
    const length = ctx.items.length;
    const tail = ctx.items.at(-1);
    const current = () => ctx.items.length === length && ctx.items.at(-1) === tail &&
      ctx.branchId === candidate.branchId && projectionPolicyRev(ctx) === policyRev;
    if (!current()) return false;
    const baseDigest = computeCompactionBasePrefixDigest(ctx.items, candidate.cutBeforeSeq);
    const window = ctx.spec.target.contextWindow;
    const check = ctx.projector.validateCompactionCandidate({
      items: ctx.items,
      branchId: ctx.branchId,
      basePrefixDigest: baseDigest,
      modelOriginKey: computeModelOriginKey(ctx.spec.target),
      policyRev,
      candidate,
    });
    if (!check.valid) return false;

    if (window !== undefined) {
      let outputLimit = effectiveMaxOutputTokens;
      const previewCheckpoint: CompactionCheckpointItem = {
        kind: "compaction_checkpoint",
        seq: ctx.commitChannel.nextSeqValue + 1,
        branchId: candidate.branchId,
        basePrefixDigest: candidate.basePrefixDigest,
        modelOriginKey: candidate.modelOriginKey,
        policyRev: candidate.policyRev,
        cutBeforeSeq: candidate.cutBeforeSeq,
        summaryText: candidate.summaryText,
      };
      const candidateItems: readonly CanonicalItem[] = [
        ...ctx.items,
        previewCheckpoint,
        ...adoptionCtx.stagedUserItems,
      ];
      let candProjected: ProjectedSendView;
      try {
        candProjected = ctx.projector.clone().project({
          branchId: ctx.branchId,
          items: candidateItems,
          target: ctx.spec.target,
          catalogRev: adoptionCtx.visibilityPlan.catalogRev,
          policyRev,
          modelPort,
          lossyModalityPolicy: ctx.spec.lossyModalityPolicy ?? "reject",
          systemPrompt: ctx.spec.systemPrompt,
          disableContinuation: true,
        });
      } catch {
        return false;
      }

      const toolChoice = adoptionCtx.isConvergenceStep
        ? ("none" as const)
        : adoptionCtx.visibilityPlan.visibleTools.length > 0
          ? ("auto" as const)
          : undefined;
      const isHardBudget = ctx.budgetLease.snapshot().hardBudget;

      let candidateInputTokens: number | undefined;
      if (modelPort.countInputTokensUpperBound) {
        try {
          const raced = await racePromiseWithAbortSignal(
            Promise.resolve().then(() =>
              modelPort.countInputTokensUpperBound!({
                runId: ctx.runId,
                attemptId: `${ctx.runId}:compaction-check`,
                target: ctx.spec.target,
                systemPrompt: ctx.spec.systemPrompt,
                messages: candProjected.fullProjectedMessages,
                tools: adoptionCtx.visibilityPlan.visibleTools,
                ...(toolChoice ? { toolChoice } : {}),
                maxOutputTokens: effectiveMaxOutputTokens,
                ...(ctx.spec.temperature !== undefined ? { temperature: ctx.spec.temperature } : {}),
                ...(ctx.spec.stopSequences ? { stopSequences: ctx.spec.stopSequences } : {}),
                ...(adoptionCtx.visibilityPlan.inlineToolDeltas
                  ? { inlineToolDeltas: adoptionCtx.visibilityPlan.inlineToolDeltas }
                  : {}),
              }),
            ),
            ctx.abortController.signal,
          );
          if (raced.aborted || ctx.cancelAccepted || ctx.deadlineExceeded) {
            return false;
          }
          const cap = measuredOutputLimit(effectiveMaxOutputTokens, raced.value);
          if (cap === undefined) return false;
          outputLimit = cap;
          candidateInputTokens = measuredInputTokens(raced.value);
          if (candidateInputTokens === undefined && isHardBudget) return false;
        } catch {
          if (isHardBudget || ctx.cancelAccepted || ctx.deadlineExceeded) {
            return false;
          }
        }
      }

      if (candidateInputTokens === undefined) {
        if (isHardBudget) {
          if (requestContainsMediaParts(candProjected.fullProjectedMessages)) {
            return false;
          }
          candidateInputTokens = computeFrozenRequestUpperBoundTokens({
            systemPrompt: ctx.spec.systemPrompt,
            fullProjectedMessages: candProjected.fullProjectedMessages,
            tools: adoptionCtx.visibilityPlan.visibleTools,
            inlineToolDeltas: adoptionCtx.visibilityPlan.inlineToolDeltas,
            toolChoice,
          });
        } else {
          candidateInputTokens = estimateProjectedRequestTokens({
            systemPrompt: ctx.spec.systemPrompt,
            fullProjectedMessages: candProjected.fullProjectedMessages,
            tools: adoptionCtx.visibilityPlan.visibleTools,
            inlineToolDeltas: adoptionCtx.visibilityPlan.inlineToolDeltas,
            toolChoice,
          });
        }
      }

      if (outputLimit >= window || candidateInputTokens > window - outputLimit) {
        return false;
      }
    }

    if (!current()) return false;
    const checkpoint: CompactionCheckpointItem = {
      kind: "compaction_checkpoint",
      seq: ctx.commitChannel.nextSeq(),
      branchId: candidate.branchId,
      basePrefixDigest: candidate.basePrefixDigest,
      modelOriginKey: candidate.modelOriginKey,
      policyRev: candidate.policyRev,
      cutBeforeSeq: candidate.cutBeforeSeq,
      summaryText: candidate.summaryText,
    };
    const fact: FactEvent = {
      channel: "fact",
      runId: ctx.runId,
      seq: ctx.commitChannel.nextSeq(),
      version: 0,
      type: "compaction_adopted",
      checkpoint,
    };
    const stale = new Error("Compaction basis changed");
    try {
      await commitJournal(ctx, [
        { kind: "canonical", item: checkpoint },
        { kind: "fact", event: fact },
      ], { validateAdmission: () => { if (!current()) throw stale; } });
      return true;
    } catch (error) {
      if (error === stale) return false;
      throw error;
    }
  };

  const buildStepCatalogAndVisibility = (
    ctx: ActiveRunContext,
    step: number,
    previousCatalogRev?: string,
  ): {
    readonly visibilityPlan: ToolVisibilityPlan;
    readonly catalogByName: Map<string, EngineToolSpec>;
    readonly metaToolNames: Set<string>;
    readonly metaBatchWrapperNames: Set<string>;
  } => {
    const { tools: catalog = [], catalogRev = "catalog-rev-1" } = ctx.spec;
    const plan: ToolVisibilityPlan = ctx.spec.toolVisibilityStrategy
      ? ctx.spec.toolVisibilityStrategy.planVisibleTools({
          runId: ctx.runId, scopeId: ctx.strategyScopeId,
          step,
          target: ctx.spec.target,
          catalog,
          catalogRev,
          previousCatalogRev,
          discoveredToolNames: ctx.discoveredTools,
        })
      : {
          catalogRev,
          visibleTools: [...catalog]
            .sort((a, b) => a.name.localeCompare(b.name, "en-US"))
            .map((tool): ProjectedToolDeclaration => ({
              name: tool.name,
              ...(tool.description !== undefined ? { description: tool.description } : {}),
              schema: tool.schema,
              ...(tool.deferLoading ? { deferLoading: true } : {}),
            })),
        };

    // The strategy's declarations and inline additions have the same freeze
    // point as the default catalog, before any estimate, reservation or send.
    const declaration = (tool: ProjectedToolDeclaration): ProjectedToolDeclaration => ({
      ...tool,
      schema: modelPort.normalizeToolSchema
        ? modelPort.normalizeToolSchema(tool.schema)
        : normalizeJsonSchemaDeterministically(tool.schema),
    });
    const visibilityPlan: ToolVisibilityPlan = {
      ...plan,
      visibleTools: deepCloneAndFreeze(plan.visibleTools.map(declaration)),
      ...(plan.inlineToolDeltas ? {
        inlineToolDeltas: deepCloneAndFreeze(plan.inlineToolDeltas.map(delta =>
          delta.action === "add" ? { ...delta, tool: declaration(delta.tool) } : delta)),
      } : {}),
    };
    const catalogByName = new Map<string, EngineToolSpec>();
    const metaToolNames = new Set<string>();
    const metaBatchWrapperNames = new Set<string>();
    for (const tool of catalog) {
      catalogByName.set(tool.name, tool);
    }
    if (visibilityPlan.metaTools) {
      for (const meta of visibilityPlan.metaTools) {
        catalogByName.set(meta.name, meta);
        metaToolNames.add(meta.name);
        if (meta.isBatchWrapper === true) {
          metaBatchWrapperNames.add(meta.name);
        }
      }
    }
    return { visibilityPlan, catalogByName, metaToolNames, metaBatchWrapperNames };
  };

  const collectStepCatalogSnapshots = (
    catalogByName: ReadonlyMap<string, EngineToolSpec>,
    metaToolNames: ReadonlySet<string>,
    metaBatchWrapperNames: ReadonlySet<string>,
  ): Readonly<Record<string, FrozenStepToolSnapshot>> => {
    const out: Record<string, FrozenStepToolSnapshot> = Object.create(null);
    for (const [name, spec] of catalogByName.entries()) {
      out[name] = computeFrozenToolSnapshot(spec, {
        isMetaTool: metaToolNames.has(name),
        isMetaWrapper: metaBatchWrapperNames.has(name),
      });
    }
    return out;
  };

  const runBeforeModelStepTransform = async (
    ctx: ActiveRunContext,
    step: number,
    policyRev: string,
    effectiveMaxOutputTokens: number,
    isConvergenceStep: boolean,
    visibilityPlan: ToolVisibilityPlan,
  ): Promise<void> => {
    if (!ctx.spec.contextTransform?.beforeModelStep) return;
    const previewUserItems = ctx.inbox.buildPreviewUserItems((await ctx.inbox.peekStagedInputsForStep()).inputs, step);
    const previewItemsBeforeTransform =
      previewUserItems.length > 0 ? [...ctx.items, ...previewUserItems] : ctx.items;
    const stepToolChoice = isConvergenceStep
      ? ("none" as const)
      : visibilityPlan.visibleTools.length > 0
        ? ("auto" as const)
        : undefined;
    let initialEstimate = Math.max(
      1,
      Math.ceil(Buffer.byteLength(canonicalJsonStringify(previewItemsBeforeTransform), "utf8") / 4),
    );
    try {
      const previewProjected = ctx.projector.clone().project({
        branchId: ctx.branchId,
        items: previewItemsBeforeTransform,
        target: ctx.spec.target,
        catalogRev: visibilityPlan.catalogRev,
        policyRev,
        modelPort,
        lossyModalityPolicy: ctx.spec.lossyModalityPolicy ?? "reject",
        systemPrompt: ctx.spec.systemPrompt,
        disableContinuation: ctx.inbox.forceFullReplay,
      });
      initialEstimate = estimateProjectedRequestTokens({
        systemPrompt: ctx.spec.systemPrompt,
        fullProjectedMessages: previewProjected.fullProjectedMessages,
        tools: visibilityPlan.visibleTools,
        inlineToolDeltas: visibilityPlan.inlineToolDeltas,
        toolChoice: stepToolChoice,
      });
      if (modelPort.countInputTokensUpperBound) {
        const counted = await racePromiseWithAbortSignal(
          Promise.resolve().then(() =>
            modelPort.countInputTokensUpperBound!({
              runId: ctx.runId,
              attemptId: `${ctx.runId}:step-${step}:precheck`,
              target: ctx.spec.target,
              systemPrompt: ctx.spec.systemPrompt,
              messages: previewProjected.fullProjectedMessages,
              tools: visibilityPlan.visibleTools,
              ...(stepToolChoice ? { toolChoice: stepToolChoice } : {}),
              maxOutputTokens: effectiveMaxOutputTokens,
              ...(ctx.spec.temperature !== undefined ? { temperature: ctx.spec.temperature } : {}),
              ...(ctx.spec.stopSequences ? { stopSequences: ctx.spec.stopSequences } : {}),
              ...(visibilityPlan.inlineToolDeltas
                ? { inlineToolDeltas: visibilityPlan.inlineToolDeltas }
                : {}),
            }),
          ),
          ctx.abortController.signal,
        );
        if (!counted.aborted) initialEstimate = measuredInputTokens(counted.value) ?? initialEstimate;
      }
    } catch {
      // Fall back to canonical heuristic when preview projection hits capability mismatch (handled below).
    }
    const transformResult = await readWhileActive(ctx.abortController.signal, () => ctx.spec.contextTransform?.beforeModelStep?.({
      runId: ctx.runId, scopeId: ctx.strategyScopeId,
      step,
      branchId: ctx.branchId,
      basePrefixDigest: sha256Hex(canonicalJsonStringify(ctx.items)),
      target: ctx.spec.target,
      items: previewItemsBeforeTransform,
      policyRev,
      estimatedInputTokens: initialEstimate,
      contextWindow: ctx.spec.target.contextWindow,
    }));
    if (transformResult?.extraContextDeltas) {
      for (const delta of transformResult.extraContextDeltas) {
        await appendContextDeltaIfChanged(ctx, delta.key, delta.value);
      }
    }
    if (transformResult?.compactionCandidate) {
      await tryAdoptCompaction(
        ctx,
        transformResult.compactionCandidate,
        policyRev,
        effectiveMaxOutputTokens,
        {
          visibilityPlan,
          stagedUserItems: previewUserItems,
          isConvergenceStep,
        },
      );
    }
  };

  const createAttemptScheduler = (
    ctx: ActiveRunContext,
    attemptId: string,
    catalogByName: ReadonlyMap<string, EngineToolSpec>,
    metaToolNames: ReadonlySet<string>,
    metaBatchWrapperNames: ReadonlySet<string>,
  ): CausalToolScheduler =>
    new CausalToolScheduler({
      priorToolActivity: priorToolActivity(ctx.settlements),
      foreground: deps.foreground,
      runId: ctx.runId,
      attemptId,
      get writerEpoch() { return ctx.commitChannel.writerEpoch; },
      getDeadlineAtMs: () => ctx.overrideDeadlineAtMs,
      isDurableJournal: journal.isDurable,
      onRevocation: ctx.onRevocation,
      admitStart: ctx.admitStart,
      tryAcquireExecutionSlot: ctx.tryAcquireExecutionSlot,
      catalogByName,
      metaToolNames,
      metaBatchWrapperNames,
      getLiveToolSpec: (toolName) => ctx.spec.tools?.find((t) => t.name === toolName),
      isToolRevoked: (toolName) => ctx.allToolsRevoked || ctx.revokedTools.has(toolName),
      isDispatchFenced: () =>
        ctx.cancelAccepted || ctx.deadlineExceeded || ctx.closingTerminalParams !== undefined || !!ctx.inbox.pendingSteer(attemptId),
      isHardBudgetExceeded: () =>
        !ctx.budgetAuthorityMissing && isHardBudgetExceeded(ctx.budgetLease.snapshot()),
      isCancelPending: () => ctx.cancelPendingCount > 0,
      waitForPendingCancel: () => waitWhileCancelPending(ctx),
      policyGate: stepPolicy(ctx, metaToolNames),
      lockCoordinator: ctx.lockCoordinator,
      slotLimiter: ctx.slotLimiter,
      spillPort,
      abortSignal: ctx.abortController.signal,
      nextSeq: () => ctx.commitChannel.nextSeq(),
      writerLiveness: ctx.writerLiveness,
      ...(sharedJournal ? {
        ensureDomainLocksReconstructed: (domain: string) => deps.recoveryOrchestrator.ensureDomainLocksReconstructed(domain),
        inspectJob: jobInspector(ctx.commitChannel, id => receipts.markConsumed(ctx.runId, id)),
        onLocalWriterActive: (key: string) => deps.recoveryOrchestrator.markLocalWriterActive(ctx.runId, key),
        onLocalWriterExited: (key: string, permit?: string) => deps.recoveryOrchestrator.unmarkLocalWriterActive(ctx.runId, key, permit),
      } : {}),
      tryConsumeBufferedApproval: (_requestId, ticket, signal) => ticket && signal ? tryBufferedApproval(ctx, ticket, signal) : undefined,
      onToolDispatched: async (info) => {
        const isAbortedBeforeDispatch = (): boolean =>
          (info.writerEpoch !== undefined && info.writerEpoch !== ctx.commitChannel.writerEpoch) ||
          Boolean(info.shouldAbort?.()) ||
          Boolean(info.abortSignal?.aborted) ||
          isRunAborted(ctx);
        if (isAbortedBeforeDispatch()) return false;
        const { intent, fact } = dispatchEntries(info, ctx.runId, ctx.commitChannel.writerEpoch, ctx.commitChannel.nextSeq());
        const entries: JournalRecord["entry"][] = [];
        if (sharedJournal) entries.push(intent);
        entries.push({ kind: "fact", event: { ...fact, attemptId } });
        const res = await ctx.commitChannel.commitEntries(entries, { abortIf: isAbortedBeforeDispatch });
        if (!res.committed) return false;
      },
      ...(sharedJournal ? {
        persistBatchPlan: async (callKey: string, batchPlan: import("./contracts.js").NestedBatchPlan, incrementalBatchPlan?: true) => {
          await commitJournal(ctx, [{kind: "writer_state_update", callKey, batchPlan,...(incrementalBatchPlan ? {incrementalBatchPlan} : {})}]);
        },
      } : {}),
      onWriterStateUpdated: update => sharedJournal
        ? recordToolOutcome(ctx, [{ kind: "writer_state_update", ...update }]) : undefined,
      onToolSettled: async settlement => {
        await recordToolOutcome(ctx, [], settlement);
        ingestDiscoveredToolsFromSettlement(settlement, ctx.discoveredTools, ctx.spec.toolVisibilityStrategy);
      },
      onNestedToolSettled: async settlement => { await recordToolOutcome(ctx, [], settlement); },
      onToolProgress: (callKey, delta) => {
        ctx.eventHub.publishProgress({
          channel: "progress",
          runId: ctx.runId,
          type: "tool_progress",
          callKey,
          delta,
        });
      },
      approvalOwners: ctx.approvalCalls,
      onApprovalRequested: async (ticket, record) => {
        const fact: FactEvent = {
          channel: "fact",
          runId: ctx.runId,
          seq: ctx.commitChannel.nextSeq(),
          version: 0,
          type: "approval_requested",
          ticket,
          ...(sharedJournal ? { record } : {}),
        };
        await commitJournal(ctx, [{ kind: "fact", event: fact }]);
      },
      onRunParked: async (info) => {
        const fact: FactEvent = {
          channel: "fact",
          runId: ctx.runId,
          seq: ctx.commitChannel.nextSeq(),
          version: 0,
          type: "run_parked",
          reason: info.reason,
          requestIdOrJobId: info.requestIdOrJobId,
        };
        if (info.reason === "awaiting_external_job") {
          try {
            await ctx.commitChannel.commitKnownOutcome([{ kind: "fact", event: fact }]);
          } catch {
            // Retained in commitChannel pending outcomes; flushed before step commit or terminal seal.
          }
          return;
        }
        await ctx.commitChannel.commitEntries([{ kind: "fact", event: fact }], {
          onFactCommitted: event => ctx.inbox.noteParked(event.seq),
        });
      },
      waitForApprovalDecision: (ticket, signal) => waitForApprovalDecision(ctx, ticket, signal),
    });

  const executeRunLoop = async (
    ctx: ActiveRunContext,
    resumedFrom?: ReconstructedRunState,
    reconnectChildren?: () => Promise<void>,
  ): Promise<void> => {
    activeDrivers.add(ctx);
    if (ctx.spec.toolVisibilityStrategy || ctx.spec.contextTransform) ctx.strategyScopeId = crypto.randomUUID();
    const { deadlineMs, ...overrides } = ctx.spec.limits ?? {};
    const limits = {
      ...RUN_LIMITS,
      ...overrides,
      deadlineAtMs:
        ctx.overrideDeadlineAtMs ??
        resumedFrom?.runDeadlineAtMs ??
        (deadlineMs !== undefined ? Date.now() + deadlineMs : undefined),
    };

    const getEffectiveDeadlineAtMs = (): number | undefined =>
      ctx.overrideDeadlineAtMs ?? limits.deadlineAtMs;

    const getEffectiveBudgetRevocationGraceMs = (): number => {
      if (ctx.deadlineExceeded) return 0;
      const effectiveDeadline = getEffectiveDeadlineAtMs();
      if (effectiveDeadline !== undefined) {
        const remaining = effectiveDeadline - Date.now();
        if (remaining <= 0) return 0;
        return Math.min(limits.budgetRevocationGraceMs, remaining);
      }
      return limits.budgetRevocationGraceMs;
    };

    let deadlineTimer: ReturnType<typeof scheduleDeadline> | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const trackWait = (timer?: ReturnType<typeof setTimeout>) => {
      idleTimer = timer;
      if (!deadlineReaders) timer?.unref();
    };
    const expire = () => {
      if (!ctx.commitChannel.closed && !ctx.cancelAccepted) {
        ctx.deadlineExceeded = true;
        ctx.abortController.abort(new DOMException("Run deadline exceeded", "AbortError"));
      }
    };
    const prepare = <T>(work: () => Promise<T>) => withContactDeadline(work, expire, trackWait);
    let deadlineReaders = 0;
    const armOrResetDeadlineTimer = (targetDeadlineAtMs: number): void => {
      deadlineTimer?.();
      deadlineTimer = undefined;
      if (ctx.commitChannel.closed || ctx.cancelAccepted) return;
      if (targetDeadlineAtMs <= Date.now()) return expire();
      deadlineTimer = scheduleDeadline(targetDeadlineAtMs, expire, !deadlineReaders);
    };
    ctx.rearmDeadlineTimer = armOrResetDeadlineTimer;

    const effectiveInitialDeadline = getEffectiveDeadlineAtMs();
    // A private run has no journal watcher to keep a pending read alive.
    // A child can acquire or replace its deadline on promotion.
    if (!sharedJournal) {
      ctx.retainDeadline = () => {
        if (++deadlineReaders === 1) { deadlineTimer?.ref(); idleTimer?.ref(); }
        return () => {
          if (--deadlineReaders === 0) { deadlineTimer?.unref(); idleTimer?.unref(); }
        };
      };
    }
    if (effectiveInitialDeadline !== undefined) {
      ctx.overrideDeadlineAtMs = effectiveInitialDeadline;
      armOrResetDeadlineTimer(effectiveInitialDeadline);
    }

    const stopExternalControlPoller = durableControlPlane.startExternalControlPoller(ctx);
    // A different process cannot signal this JS isolate. Check each complete
    // proposal and the stream cut, never each text or argument fragment.
    const checkControl = sharedJournal && !isDirectMemoryJournal(journal) ? async () => {
      const hint = await journal.peekRunVersionHint?.(ctx.runId);
      if (hint === undefined || hint > ctx.commitChannel.version)
        await durableControlPlane.syncActiveRunWithExternalJournal(ctx);
    } : undefined;

    let lastAssistantText = resumedFrom?.lastAssistantText ?? "";
    let step = resumedFrom?.currentStep ?? 0;
    let previousCatalogRev: string | undefined;
    let parkedAndExited = false;
    let unmaterializedCheckpoint: UnmaterializedCheckpointRef | undefined = resumedFrom?.parkedState
      ? {
          clearPersistedParkedState: true,
          getState: () => ({
            parkedState: resumedFrom.parkedState!,
            extraEntries: [],
            consumedCommandIds: [],
          }),
        }
      : resumedFrom?.inFlightTurn
        ? {
            clearPersistedParkedState: false,
            getState: () => {
              const ift = resumedFrom.inFlightTurn!;
              return {
                parkedState: parkedTurn(ift, {
                  settlements: ift.assistantBlocks.flatMap(block => {
                    if (block.type !== "tool_call") return [];
                    const prior = resumedFrom.settledFactsByCallKey.get(block.callKey) ??
                      resumedFrom.allIntentsByCallKey.get(block.callKey)?.settledSnapshot;
                    return prior ? [prior] : [];
                  }),
                  unconfirmedEffects: resumedFrom.unconfirmedEffects,
                  terminateAfterCallTriggered: false, terminateCallFailed: false,
                }),
                extraEntries: [],
                consumedCommandIds: [],
              };
            },
          }
        : undefined;

    const closeInterrupted = async (error: unknown, publishing?: boolean) => {
      const { clearPersistedParkedState, catalogByName, getState } = unmaterializedCheckpoint!;
      unmaterializedCheckpoint = undefined;
      const current = getState();
      const { step, attemptId } = current.parkedState;
      const catalog = catalogByName ?? buildStepCatalogAndVisibility(ctx, step).catalogByName;
      const scheduler = createAttemptScheduler(ctx, attemptId, catalog, new Set(), new Set());
      const { closeInterruptedCheckpoint } = await import("./checkpoint-driver.js");
      return closeInterruptedCheckpoint(ctx, current, error, scheduler, clearPersistedParkedState, publishing);
    };

    const parkRunAndRelease = async (
      parkedState: DurableParkedRunState,
      extraEntries: readonly JournalRecord["entry"][] = [],
    ): Promise<void> => {
      const { parkDurableRunAndReleaseStack } = await import("./checkpoint-driver.js");
      await parkDurableRunAndReleaseStack({
        ctx,
        stepTools: unmaterializedCheckpoint?.catalogByName,
        parkedState,
        extraEntries,
        activeRuns,
        parkedWaiters,
        withRunControlLock,
        commitJournal: (c, entries) => commitJournal(c, entries),
        scheduleWake: (id, epoch) => durableControlPlane.scheduleParkWake(id, epoch),
      });
      parkedAndExited = true;
    };

    const sealForAbortOrDeadline = async (): Promise<void> => {
      if (ctx.closingTerminalParams) {
        await sealIrrevocableTerminal(ctx, ctx.closingTerminalParams);
        return;
      }
      if (ctx.deadlineExceeded && !ctx.cancelAccepted) {
        await sealIrrevocableTerminal(ctx, {
          nominalStatus: "limit_exceeded",
          finalOutputText: lastAssistantText,
          error: {
            code: "deadline_exceeded",
            message: "Run deadline exceeded.",
          },
        });
      } else {
        await sealIrrevocableTerminal(ctx, {
          nominalStatus: "completed",
          finalOutputText: lastAssistantText,
        });
      }
    };

    const trySealNaturalCompletedUnlessPendingInbox = async (): Promise<boolean> => {
      await teardownForegroundChildren(ctx, "Parent run completed");
      let naturalSealFailures = 0;
      while (true) {
        const turnEndOutcome = await withRunControlLock(
          ctx.runId,
          async (): Promise<
            | { readonly action: "sealed" }
            | { readonly action: "continue_step" }
            | { readonly action: "seal_irrevocable" }
            | { readonly action: "recheck_after_external" }
            | { readonly action: "retry_natural_seal"; readonly err: unknown }
          > => {
            const turnEndDeadlineAtMs = getEffectiveDeadlineAtMs();
            if (
              !ctx.cancelAccepted &&
              turnEndDeadlineAtMs !== undefined &&
              Date.now() >= turnEndDeadlineAtMs
            ) {
              ctx.deadlineExceeded = true;
            }
            if (isRunAborted(ctx) || ctx.closingTerminalParams !== undefined) {
              return { action: "seal_irrevocable" };
            }
            if (ctx.inbox.hasPendingInputsAtTurnEndLocked()) {
              return { action: "continue_step" };
            }
            if (deps.runTree?.needsForegroundTeardown(ctx)) {
              // A spawn crossed the first drain. Stop new work, keeping input
              // admission open until the terminal includes all later arrivals.
              ctx.closingTerminalParams = { nominalStatus: "completed", finalOutputText: lastAssistantText };
              return { action: "seal_irrevocable" };
            }
            try {
              await sealAndCloseTerminalLocked(
                ctx,
                {
                  nominalStatus: "completed",
                  finalOutputText: lastAssistantText,
                },
                { irrevocable: false },
              );
              return { action: "sealed" };
            } catch (sealErr) {
              if (sealErr instanceof ExternalStateInvalidatedTerminalError) {
                return { action: "recheck_after_external" };
              }
              return { action: "retry_natural_seal", err: sealErr };
            }
          },
        );
        if (turnEndOutcome.action === "recheck_after_external") {
          continue;
        }
        if (turnEndOutcome.action === "continue_step") {
          return false;
        }
        if (turnEndOutcome.action === "sealed") {
          return true;
        }
        if (turnEndOutcome.action === "seal_irrevocable") {
          await sealForAbortOrDeadline();
          return true;
        }
        naturalSealFailures += 1;
        if (naturalSealFailures > MAX_TRANSIENT_SEAL_RETRIES) {
          throw turnEndOutcome.err;
        }
        await Promise.resolve();
      }
    };

    const finishTurn = async (
      state: TurnProgress | DurablePendingTerminalAfterTurn,
      measuredLimit?: UsageLimitCode,
    ): Promise<boolean> => {
      let pending: DurablePendingTerminalAfterTurn | undefined;
      if ("reason" in state) {
        pending = applyUsageLimit(state, measuredLimit);
      } else {
        const { turn, outcome, extraEntries = [], consumedCommandIds = [], catalogByName } = state;
        if (ctx.activeScheduler) ctx.activeScheduler = undefined;
        const { fatalDispatchError: failure } = outcome;
        if (failure instanceof StaleWriterEpochError) throw failure;
        if (turn && turn.stopReason !== "interrupted") lastAssistantText = assistantTurnText(turn.assistantBlocks) || lastAssistantText;
        if (outcome.unconfirmedEffects.length) {
          const seen = new Set(ctx.unconfirmedEffects.map(effect => effect.callKey));
          for (const effect of outcome.unconfirmedEffects) {
            if (!seen.has(effect.callKey)) ctx.unconfirmedEffects.push(effect);
            seen.add(effect.callKey);
          }
        }
        const consumed = () => {
          for (const id of consumedCommandIds) receipts.markConsumed(ctx.runId, id);
        };
        const decision = decideTurn(state, !!sharedJournal,
          !ctx.budgetAuthorityMissing && isHardBudgetExceeded(ctx.budgetLease.snapshot()));
        if (decision.action === "park") {
          const parkedState = decision.checkpoint;
          unmaterializedCheckpoint = {
            catalogByName, clearPersistedParkedState: Boolean(state.clearParkedState),
            getState: () => ({ parkedState, extraEntries, consumedCommandIds }),
          };
          try {
            await parkRunAndRelease(parkedState, extraEntries);
          } catch (error) {
            if (error instanceof StaleWriterEpochError || error instanceof UnconfirmedJournalAppend) throw error;
            return finishTurn(await closeInterrupted(error, true), measuredLimit);
          }
          unmaterializedCheckpoint = undefined;
          consumed();
          return true;
        }

        pending = applyUsageLimit(decision.pending, measuredLimit);

        const prefix = state.clearParkedState
          ? [...extraEntries, { kind: "parked_state" as const, state: null }]
          : extraEntries;
        unmaterializedCheckpoint = undefined;
        if (turn) {
          await commitTurnAndSettlements(ctx, turn, outcome.settlements,
            prefix, pending, consumed);
        } else if (prefix.length) {
          await ctx.commitChannel.commitKnownOutcome(prefix, { onCommitted: consumed });
        } else {
          consumed();
        }
      }

      const finalOutputText = lastAssistantText;
      if (pending?.reason === "failed_after_turn") {
        await sealIrrevocableTerminal(ctx, {
          nominalStatus: "failed", finalOutputText,
          error: { code: pending.errorCode ?? "model_error", message: pending.errorMessage ?? "Run failed before terminal seal." },
        });
      } else if (pending?.reason === "durability_required" && pending.durabilityRequired) {
        const { durabilityRequired } = pending;
        await sealIrrevocableTerminal(ctx, {
          nominalStatus: "failed", finalOutputText, durabilityRequired,
          error: { code: "durability_required",
            message: new DurabilityRequiredError(durabilityRequired.reason, durabilityRequired.callKey).message },
        });
      } else if (pending?.reason === "terminate_after_call") {
        await sealIrrevocableTerminal(ctx, {
          nominalStatus: pending.terminateCallFailed ? "failed" : "completed", finalOutputText,
          ...(pending.terminateCallFailed
            ? { error: { code: "model_error", message: "Call bound with terminateAfterCall failed." } } : {}),
        });
      } else if (isRunAborted(ctx)) {
        await sealForAbortOrDeadline();
      } else if (pending?.reason === "hard_budget_exceeded" || pending?.reason === "budget_exceeded" ||
          pending?.reason === "context_overflow") {
        const code = pending.reason === "context_overflow" ? "context_overflow" : "budget_exceeded";
        await sealIrrevocableTerminal(ctx, {
          nominalStatus: "limit_exceeded", finalOutputText,
          error: { code, message: code === "context_overflow"
            ? "The model input exceeded the per-attempt limit." : "Usage exceeded the run budget." },
        });
      } else if (pending?.reason === "convergence_step") {
        await sealIrrevocableTerminal(ctx, {
          nominalStatus: "limit_exceeded", finalOutputText,
          error: { code: "step_limit_exceeded", message: `Reached maxSteps (${limits.maxSteps}) convergence boundary.` },
        });
      } else if (pending?.reason === "natural_end_turn") {
        const transform = ctx.spec.contextTransform;
        if (transform?.beforeNaturalClose) {
          await prepare(() => readWhileActive(ctx.abortController.signal, () => transform.beforeNaturalClose!({
            runId: ctx.runId, step: "turn" in state && state.turn ? state.turn.step : step, items: ctx.items,
          })));
        }
        return trySealNaturalCompletedUnlessPendingInbox();
      } else {
        return false;
      }
      return true;
    };

    const withinLimits = (retry: RetryCheckpoint) => {
      if (retry.earliestMs === undefined) return false;
      // A claim may narrow the limits. Check the remaining wait against the
      // same admission rule, without restarting the original backoff.
      const nowMs = Date.now();
      return computeRetryDelayMs({
        retryIndex: retry.used - 1, maxRetries: limits.maxModelRetriesPerStep,
        retryAfterMs: Math.max(0, retry.earliestMs - nowMs), baseDelayMs: 0,
        maxDelayMs: limits.retryMaxDelayMs, nowMs, deadlineAtMs: getEffectiveDeadlineAtMs(),
      }).allowed;
    };
    try {
      if (resumedFrom) {
        if (resumedFrom.requiresFullReplay) ctx.inbox.requireFullReplay();
        if (sharedJournal) {
          const refusal = await reconcileAttempts(ctx.budgetLease, resumedFrom.budgetIntents, resumedFrom,
            ctx.commitChannel, ctx.abortController.signal, getEffectiveBudgetRevocationGraceMs,
            verifiedPricing(ctx.spec), ctx.budgetAuthorityMissing);
          const plan = resumedFrom.retry;
          if (refusal && !(plan?.failure && !withinLimits(plan))) throw refusal.failure;
        }
        await reconnectChildren?.();
        const { driveResumedCheckpoint } = await import("./checkpoint-driver.js");
        // Claims may tighten a ceiling after payment, parking or even pairing.
        // Use the original attempt's receipt; the run total already includes it.
        const checkpoint = resumedFrom.parkedState ?? resumedFrom.inFlightTurn;
        const reported = !checkpoint && limits.softMaxInputTokensPerAttempt !== undefined
          ? resumedFrom.facts.findLast((f): f is Extract<FactEvent, { type: "budget_updated" }> =>
            f.type === "budget_updated" && f.attemptId !== undefined)?.usageDelta
          : checkpoint?.usage;
        const limit = usageLimit(limits, ctx.totalUsage, reported);
        const resumeOutcome = await driveResumedCheckpoint({
          usageLimit: limit,
          revocationGrace: getEffectiveBudgetRevocationGraceMs,
          prepare,
          foreground: deps.foreground,
          ctx,
          resumedFrom,
          isDurableJournal: journal.isDurable,
          waitForPendingCancel: () => waitWhileCancelPending(ctx),
          spillPort,
          recoveryOrchestrator: deps.recoveryOrchestrator,
          receipts,
          buildStepCatalogAndVisibility,
          createAttemptScheduler,
          sharedJournal,
          ingestDiscoveredToolsFromSettlement: (s, names) => ingestDiscoveredToolsFromSettlement(s, names, ctx.spec.toolVisibilityStrategy),
          commitJournal: (c, entries) => commitJournal(c, entries),
          setUnmaterializedCheckpoint: ref => { unmaterializedCheckpoint = ref; },
        });
        const completion = resumeOutcome ?? (limit && { reason: limit });
        if (completion && await finishTurn(completion, limit)) return;
        ctx.checkpointBindings = undefined;
      }

      // Repair an older opening cut between its user input and its last initial context item.
      if (resumedFrom && ctx.spec.initialContext && !resumedFrom.inFlightTurn && !resumedFrom.parkedState &&
          !resumedFrom.pendingTerminalAfterTurn) {
        const inputIndex = openingInputIndex(resumedFrom) ?? -1;
        const suffix = ctx.items.slice(inputIndex + 1);
        if (inputIndex >= 0 && suffix.every(item => item.kind === "context_delta")) {
          const present = new Set(suffix.map(item => item.key));
          const missing: JournalRecord["entry"][] = [];
          for (const [key, value] of Object.entries(ctx.spec.initialContext).sort(([a], [b]) => a.localeCompare(b, "en-US"))) {
            if (!present.has(key)) missing.push({ kind: "canonical", item: {
              kind: "context_delta", seq: ctx.commitChannel.nextSeq(), key, value, digest: sha256Hex(`${key}=${value}`),
            } });
          }
          if (missing.length) {
            await commitJournal(ctx, missing);
            for (const entry of missing) if (entry.kind === "canonical" && entry.item.kind === "context_delta")
              ctx.trackedContextValues.set(entry.item.key, entry.item.value);
          }
        }
      }

      while (true) {
        if (isRunAborted(ctx)) {
          await sealForAbortOrDeadline();
          return;
        }
        const stepDeadlineAtMs = getEffectiveDeadlineAtMs();
        if (stepDeadlineAtMs !== undefined && Date.now() >= stepDeadlineAtMs) {
          ctx.deadlineExceeded = true;
          await sealForAbortOrDeadline();
          return;
        }


        const nextStep = step + 1;
        if (nextStep > limits.maxSteps + 1) {
          await sealIrrevocableTerminal(ctx, {
            nominalStatus: "limit_exceeded",
            finalOutputText: lastAssistantText,
            error: {
              code: "step_limit_exceeded",
              message: `Exceeded maximum steps (${limits.maxSteps}).`,
            },
          });
          return;
        }
        step = nextStep;
        ctx.currentStep = step;
        const isConvergenceStep = step > limits.maxSteps;
        const previous = resumedFrom?.retry?.step === step ? resumedFrom.retry : undefined;
        const finishAttempt = async (plan: RetryCheckpoint) => {
          if (isRunAborted(ctx)) return sealForAbortOrDeadline();
          const result = plan.failure ?? {
            nominalStatus: "limit_exceeded" as const,
            error: { code: plan.overflow ? "context_overflow" as const : "model_error" as const,
              message: "The previous attempt cannot be retried within the current run limits." },
          };
          await sealIrrevocableTerminal(ctx, { ...result, finalOutputText: lastAssistantText });
        };
        if (previous && !withinLimits(previous)) {
          await finishAttempt(previous);
          return;
        }
        if (ctx.budgetAuthorityMissing) {
          await sealIrrevocableTerminal(ctx, {
            nominalStatus: "limit_exceeded",
            finalOutputText: lastAssistantText,
            error: {
              code: "budget_exceeded",
              message:
                "External budget authority is required on cold resume; refusing new model spend.",
            },
          });
          return;
        }
        ctx.inbox.beginStep(isConvergenceStep);

        const policyRev = projectionPolicyRev(ctx);
        const effectiveMaxOutputTokens = Math.min(
          ctx.spec.maxOutputTokens ?? ctx.spec.target.maxOutputTokens ?? 4096,
          ctx.spec.target.maxOutputTokens ?? Number.MAX_SAFE_INTEGER,
        );

        const { visibilityPlan, catalogByName, metaToolNames, metaBatchWrapperNames } =
          buildStepCatalogAndVisibility(ctx, step, previousCatalogRev);
        previousCatalogRev = visibilityPlan.catalogRev;

        if (ctx.spec.contextTransform?.beforeModelStep) await prepare(() => runBeforeModelStepTransform(
          ctx,
          step,
          policyRev,
          effectiveMaxOutputTokens,
          isConvergenceStep,
          visibilityPlan,
        ));

        const projectCurrentStepView = (staged: readonly QueuedInput[]): ProjectedSendView => {
          const itemsForProjection =
            staged.length > 0
              ? [...ctx.items, ...ctx.inbox.buildPreviewUserItems(staged, step)]
              : ctx.items;
          const activeProjector = staged.length > 0 ? ctx.projector.clone() : ctx.projector;
          return activeProjector.project({
            branchId: ctx.branchId,
            items: itemsForProjection,
            catalog: visibilityPlan,
            target: ctx.spec.target,
            catalogRev: visibilityPlan.catalogRev,
            policyRev,
            modelPort,
            lossyModalityPolicy: ctx.spec.lossyModalityPolicy ?? "reject",
            systemPrompt: ctx.spec.systemPrompt,
            disableContinuation: ctx.inbox.forceFullReplay,
          });
        };

        let stepOverflowRetried = false;
        let retryIndex = 0;
        // Reattach to the same settled attempt, not a fresh allowance. Both
        // overflow recovery and transient errors re-enter here before sending.
        const repeat = async (retry: RetryCheckpoint, alreadyCompacted = false, estimate?: number): Promise<boolean> => {
          if (!withinLimits(retry)) return false;
          const at = retry.earliestMs!;
          if (at > Date.now()) {
            try { await sleepAbortable(at - Date.now(), ctx.abortController.signal); }
            catch (error) { if (!isRunAborted(ctx)) throw error; }
          }
          if (isRunAborted(ctx)) return false;
          if (retry.overflow && !alreadyCompacted) {
            if (retry.repaired || !ctx.spec.contextTransform?.onContextOverflow) return false;
            const estimatedInputTokens = estimate ??
              projectCurrentStepView((await ctx.inbox.peekStagedInputsForStep()).inputs).estimatedInputTokens;
            const cand = await prepare(() => readWhileActive(ctx.abortController.signal, () =>
              ctx.spec.contextTransform?.onContextOverflow?.({
                runId: ctx.runId, scopeId: ctx.strategyScopeId, step, branchId: ctx.branchId,
                basePrefixDigest: sha256Hex(canonicalJsonStringify(ctx.items)),
                target: ctx.spec.target, items: ctx.items, policyRev,
                estimatedInputTokens, contextWindow: ctx.spec.target.contextWindow,
              })));
            if (!cand || isRunAborted(ctx)) return false;
            const { inputs } = await ctx.inbox.peekStagedInputsForStep();
            if (!await prepare(() => tryAdoptCompaction(ctx, cand, policyRev, effectiveMaxOutputTokens, {
              visibilityPlan, stagedUserItems: ctx.inbox.buildPreviewUserItems(inputs, step), isConvergenceStep,
            }))) return false;
          }
          stepOverflowRetried = !!(retry.repaired || retry.overflow);
          retryIndex = retry.used;
          return true;
        };
        if (previous && !await repeat(previous, resumedFrom?.overflowAdopted)) {
          await finishAttempt(previous);
          return;
        }

        while (true) {
          if (isRunAborted(ctx)) {
            await sealForAbortOrDeadline();
            return;
          }

          // Transform and repair previews are advisory. Freeze exactly the batch
          // we will meter, admit and (only on proven delivery) mark consumed.
          const { inputs: attemptStagedInputs, version: inputVersion } = await ctx.inbox.peekStagedInputsForStep();
          const projected = projectCurrentStepView(attemptStagedInputs);

          const attemptId = toolAttemptId(ctx.runId, ctx.commitChannel.writerEpoch, step, retryIndex);
          const toolChoice = isConvergenceStep
            ? ("none" as const)
            : visibilityPlan.visibleTools.length > 0
              ? ("auto" as const)
              : undefined;

          const budgetRes = await prepare(() => prepareAndReserveAttemptBudget({
            contact: { step, used: retryIndex + 1, repaired: stepOverflowRetried },
            runId: ctx.runId,
            attemptId,
            spec: ctx.spec,
            projected,
            visibilityPlan,
            toolChoice,
            effectiveMaxOutputTokens,
            modelPort,
            budgetLease: ctx.budgetLease,
            localAttempts: journal.isDurable ? undefined : deps.ownedMemoryJournal ?? deps.budgetCoordinator,
            ...(sharedJournal && (ctx.parentRunId !== undefined || ctx.appliedDetachedTransferId !== undefined) && {
              resolveBudgetLease: id => durableControlPlane.resolveAttemptLease(ctx, id),
            }),
            commitChannel: ctx.commitChannel,
            runAbortSignal: ctx.abortController.signal,
            isRunAborted: () => isRunAborted(ctx),
            getEffectiveBudgetRevocationGraceMs,
            persistBudgetIntents: sharedJournal,
          }));
          if (budgetRes.kind === "aborted") {
            await sealForAbortOrDeadline();
            return;
          }
          if (budgetRes.kind === "terminal") {
            await sealIrrevocableTerminal(ctx, {
              nominalStatus: budgetRes.nominalStatus,
              finalOutputText: lastAssistantText,
              error: budgetRes.error,
            });
            return;
          }

          if (isRunAborted(ctx)) {
            await budgetRes.revokeBeforeStream();
            await sealForAbortOrDeadline();
            return;
          }

          const scheduler = createAttemptScheduler(
            ctx,
            attemptId,
            catalogByName,
            metaToolNames,
            metaBatchWrapperNames,
          );
          ctx.activeScheduler = scheduler;
          const { tracker: attemptTracker, attemptAbort, onStart, finish } =
            ctx.inbox.beginAttempt(attemptId, step, attemptStagedInputs, modelPort, ctx.abortController.signal,
              () => isRunAborted(ctx) || !!ctx.closingTerminalParams);
          let itemsLenBeforeAttempt = ctx.items.length;

          const { preparedInput } = budgetRes;
          const candidate = projected.continuationToken;
          // A host projection cannot inherit an unverified prefix or an ID remap:
          // native suffixes must refer to the exact calls the provider issued.
          const continuationToken = candidate && (preparedInput
            ? preparedInput.canContinue && isDeepStrictEqual(projected.messages, projected.fullProjectedMessages.slice(candidate.projectedItemCount))
            : !candidate.inputDigest) ? candidate : undefined;
          const finishProgress = checkControl || modelPort.steerInFlight
            ? ctx.eventHub.beginModelProgress(!!checkControl, () =>
              !attemptAbort.signal.aborted && !ctx.abortController.signal.aborted && !ctx.inbox.pendingSteer(attemptId))
            : undefined;
          const streamResult = await consumeModelAttemptStream({
            checkControl,
            admitStart: ctx.admitStart, inputVersion, onStart,
            appendCommandId: attemptStagedInputs.find(entry => entry.kind === "append_input")?.commandId,
            deadlineAtMs: getEffectiveDeadlineAtMs(),
            writerEpoch: ctx.commitChannel.writerEpoch,
            runId: ctx.runId,
            attemptId,
            target: ctx.spec.target,
            systemPrompt: ctx.spec.systemPrompt,
            messages: continuationToken ? projected.messages : projected.fullProjectedMessages,
            tools: visibilityPlan.visibleTools,
            toolChoice,
            maxOutputTokens: budgetRes.effectiveMaxOutputTokens,
            temperature: ctx.spec.temperature,
            stopSequences: ctx.spec.stopSequences,
            continuationToken, preparedInput,
            inlineToolDeltas: visibilityPlan.inlineToolDeltas,
            modelPort,
            attemptAbort,
            limits,
            onIdleTimer: trackWait,
            modelIdleWarnThresholdRatio: ctx.spec.modelIdleWarnThresholdRatio,
            isRunAborted: () => isRunAborted(ctx) || attemptAbort.signal.aborted,
            isConvergenceStep,
            exposeRawReasoningProgress: ctx.spec.exposeRawReasoningProgress === true,
            scheduler,
            eventHub: ctx.eventHub,
            onPositiveRemoteDelivery: () =>
              ctx.inbox.commitStagedInputsOnDelivery(attemptTracker, () => {
                itemsLenBeforeAttempt = ctx.items.length;
                if (!isRunAborted(ctx) && !attemptAbort.signal.aborted) {
                  ctx.projector.project({
                    branchId: ctx.branchId,
                    items: ctx.items,
                    target: ctx.spec.target,
                    catalogRev: visibilityPlan.catalogRev,
                    policyRev,
                    modelPort,
                    lossyModalityPolicy: ctx.spec.lossyModalityPolicy ?? "reject",
                    systemPrompt: ctx.spec.systemPrompt,
                    disableContinuation: ctx.inbox.forceFullReplay,
                  });
                }
              }),
          });

          if (streamResult.streamStarted && checkControl) await checkControl();
          const steer = finish(!!streamResult.streamErrorFrame || !streamResult.receivedTurnEnd);
          if (!steer) finishProgress?.();

          const startRefusal = !streamResult.streamStarted && streamResult.streamErrorFrame?.error instanceof ExecutionStartRefusedError
            ? streamResult.streamErrorFrame.error : undefined;
          if (startRefusal?.reason === "steer_pending" || startRefusal?.reason === "writer_replaced_before_dispatch") {
            // No contact: retire only this projection's reservation, keeping
            // the same step, retry allowance and one execution of host hooks.
            ctx.activeScheduler = undefined;
            await budgetRes.revokeBeforeStream();
            if (sharedJournal) await durableControlPlane.syncActiveRunWithExternalJournal(ctx);
            continue;
          }
          if (startRefusal?.reason === "cancelled_before_dispatch" && !isRunAborted(ctx)) {
            await durableControlPlane.syncActiveRunWithExternalJournal(ctx);
          }
          const { ended, disposition, retry, requiresFullReplay } = decideAttempt({
            stream: streamResult, startRefusal, step, retryIndex, nowMs: Date.now(), deadlineAtMs: getEffectiveDeadlineAtMs(),
            retryBaseDelayMs: limits.retryBaseDelayMs, retryMaxDelayMs: limits.retryMaxDelayMs,
            maxModelRetriesPerStep: limits.maxModelRetriesPerStep, cancelled: isRunAborted(ctx),
            canRepairOverflow: !!ctx.spec.contextTransform?.onContextOverflow, repaired: stepOverflowRetried,
            hasCalls: scheduler.hasActiveSlots, preemptedBy: steer?.commandId,
            pendingSteer: !!steer, fullReplay: ctx.inbox.forceFullReplay,
            usedContinuationToken: !!continuationToken,
          });
          const mayRepair = !scheduler.hasActiveSlots && streamResult.turnText.length > 0 &&
            ctx.spec.contextTransform?.afterTextOnlyTurn !== undefined;
          let turn: DurableInFlightTurnState = {
            attemptId, step, origin: pickModelOrigin(ctx.spec.target), requiresFullReplay,
            ...(ended && (steer || ctx.cancelAccepted) && { closedThroughSeq: steer?.seq ?? ctx.commitChannel.nextSeqValue }),
            stopReason: ended && !ctx.cancelAccepted ? streamResult.stopReason : "interrupted",
            assistantBlocks: !ended && (steer || ctx.cancelAccepted)
              ? streamResult.assistantBlocks.filter(block => block.type === "tool_call") : streamResult.assistantBlocks,
            lastAssistantText: streamResult.turnText || lastAssistantText,
            ...(mayRepair ? { turnText: streamResult.turnText } : {}),
            ...(streamResult.attemptUsage ? { usage: streamResult.attemptUsage } : {}),
            ...(streamResult.invalidCallErrors ? { invalidCallErrors: streamResult.invalidCallErrors } : {}),
            ...(isConvergenceStep ? { isConvergenceStep: true } : {}),
            stepToolSnapshots: sharedJournal && ended
              ? collectStepCatalogSnapshots(catalogByName, metaToolNames, metaBatchWrapperNames) : {},
            mutationsUnlocked: false,
          };
          const computeTurnContinuationToken = (): AssistantTurnItem["continuationToken"] => {
            if (!streamResult.responseId || !ended) return undefined;
            // Only the continuation hint is speculative. A projection failure
            // cannot invalidate a closed turn or suppress its payment.
            try {
              const preTurnFullMessages =
                ctx.items.length !== itemsLenBeforeAttempt
                  ? ctx.projector.project({
                      branchId: ctx.branchId,
                      items: ctx.items,
                      target: ctx.spec.target,
                      catalogRev: visibilityPlan.catalogRev,
                      policyRev,
                      modelPort,
                      lossyModalityPolicy: ctx.spec.lossyModalityPolicy ?? "reject",
                      systemPrompt: ctx.spec.systemPrompt,
                      disableContinuation: ctx.inbox.forceFullReplay,
                    }).fullProjectedMessages
                  : projected.fullProjectedMessages;
              const previewMsg = ctx.projector.previewAssistantTurnMessage(
                assistantItem(turn, 0),
                ctx.spec.target,
                { modelPort, historyItems: ctx.items },
              );
              const nextFullMessages = previewMsg
                ? [...preTurnFullMessages, previewMsg]
                : preTurnFullMessages;
              return {
                origin: pickModelOrigin(ctx.spec.target),
                responseId: streamResult.responseId,
                projectedItemCount: nextFullMessages.length,
                prefixDigest: computeContinuationPrefixDigest(
                  ctx.spec.systemPrompt,
                  nextFullMessages, visibilityPlan,
                ),
                ...(preparedInput?.inputDigest && { inputDigest: preparedInput.inputDigest }),
                compactionSeq: projected.activeCompactionSeq,
              };
            } catch {
              return undefined;
            }
          };

          const prefixLength = ctx.items.length;
          if (!steer && streamResult.responseId && ended) {
            turn = { ...turn, continuationToken: computeTurnContinuationToken() };
          }

          // Freeze the model outcome and every call identity before a slow
          // early reader can postpone either the receipt or the final pairs.
          let interrupted: Awaited<ReturnType<typeof scheduler.finalizeStep>> | undefined;
          const calls = !ended && turn.assistantBlocks.some(b => b.type === "tool_call");
          let settlementRes: Awaited<ReturnType<typeof settleAttemptBudgetAfterStream>>;
          try {
            settlementRes = await settleAttemptBudgetAfterStream({
              onTimer: trackWait, turn, retry, disposition,
              afterEvidence: async () => {
                if (!ended) {
                  interrupted = await finishCalls(scheduler, turn);
                  if (calls) await commitTurnAndSettlements(ctx, turn,
                    interrupted.settlements, [], undefined, () => {});
                } else if (sharedJournal && scheduler.hasActiveSlots) {
                  await scheduler.flushKnownResults();
                  await ctx.commitChannel.flushPendingOutcomes();
                }
              },
              onUsage: usage => {
                ctx.totalUsage = addNormalizedUsage(ctx.totalUsage, usage);
                turn = { ...turn, usage };
                return usageLimit(limits, ctx.totalUsage, usage);
              },
              runAbortSignal: ctx.abortController.signal,
              pricing: verifiedPricing(ctx.spec),
              budgetLease: budgetRes.boundBudgetLease,
              reconciler: budgetRes.reconciler,
              reservation: budgetRes.reservation,
              reservationEpoch: budgetRes.reservationEpoch,
              commitChannel: ctx.commitChannel,
              persistBudgetIntents: sharedJournal,
            });
          } catch (settleErr) {
            attemptTracker.windowAbort.abort();
            if (steer) finishProgress?.();
            if (settleErr instanceof StaleWriterEpochError) throw settleErr;
            if (!ended) {
              if (!interrupted) throw settleErr;
              if (retry?.failure && !withinLimits(retry)) {
                if (!await finishTurn({ outcome: interrupted })) await finishAttempt(retry);
              } else {
                const failure = isRunAborted(ctx) ? undefined : settleErr;
                await finishTurn({ outcome: { ...interrupted, fatalDispatchError: failure } });
              }
              return;
            }
            const outcome = await finishCalls(scheduler, turn, "dispatch_failed");
            if (outcome.fatalDispatchError instanceof StaleWriterEpochError) throw outcome.fatalDispatchError;
            const known = new Map(outcome.settlements.map(s => [s.callKey, s]));
            const failed = turnFailure(ctx.inbox.resolveControl(turn), isRunAborted(ctx) ? undefined : settleErr,
              key => known.get(key), outcome.unconfirmedEffects);
            await finishTurn(failed);
            return;
          }
          // Unsent reservations have been settled. Keep storage and stale-writer failures on the run-level path.
          if (streamResult.streamErrorFrame && (streamResult.streamErrorFrame.error instanceof JournalOperationFailure || (!streamResult.streamStarted && !startRefusal))) {
            throw streamResult.streamErrorFrame.error;
          }
          const { exceeded: hardBudgetExceededAfterSettle, limit } = settlementRes;

          await ctx.inbox.convergeAttemptHandoffs({
            tracker: attemptTracker,
            canWait: !isRunAborted(ctx),
            deadlineAtMs: getEffectiveDeadlineAtMs(),
            steerHandoffGraceMs: limits.steerHandoffGraceMs,
          });

          if (steer) finishProgress?.();
          ctx.inbox.finishReplay(requiresFullReplay);

          if (interrupted && retry) {
            if (await finishTurn({ outcome: { ...interrupted, hardBudgetExceeded: hardBudgetExceededAfterSettle } }, limit)) return;
            if (retry.preemptedBy !== undefined) break;
            if (await repeat(retry, false, projected.estimatedInputTokens)) continue;
            await finishAttempt(retry);
            return;
          }

          turn = ctx.inbox.resolveControl(settlementRes.turn ?? turn);
          if (turn.stopReason !== "interrupted" && streamResult.responseId && (steer || ctx.items.length !== prefixLength)) {
            turn = { ...turn, continuationToken: computeTurnContinuationToken() };
          }
          const unlocked = limit ? turn : await unlockTurn(ctx, turn, catalogByName, () => scheduler, prepare);
          if ("outcome" in unlocked) {
            if (await finishTurn(unlocked)) return;
            break;
          }
          if (sharedJournal && unlocked !== turn) {
            await commitJournal(ctx, [{ kind: "in_flight_turn", state: unlocked }]);
          }
          const outcome = await finishCalls(scheduler, unlocked, limit);
          if (await finishTurn({ turn: unlocked, outcome, catalogByName }, limit)) return;
          break;
        }
      }
    } catch (err) {
      if (ctx.activeScheduler) {
        const seenCallKeys = new Set(ctx.unconfirmedEffects.map((u) => u.callKey));
        for (const u of ctx.activeScheduler.collectUnconfirmedEffects()) {
          if (!seenCallKeys.has(u.callKey)) {
            seenCallKeys.add(u.callKey);
            ctx.unconfirmedEffects.push(u);
          }
        }
        ctx.activeScheduler = undefined;
      }
      const handleStaleWriterEpoch = async (): Promise<void> => {
        if (err instanceof StaleWriterEpochError && err.runId === ctx.runId)
          durableControlPlane.retireSuperseded(ctx, err.currentEpoch);
        if (activeRuns.get(ctx.runId) === ctx) {
          activeRuns.delete(ctx.runId);
          if (sharedJournal) deps.recoveryOrchestrator.releaseRun(ctx.runId);
        }
        const newerCtx = activeRuns.get(ctx.runId);
        if (newerCtx && newerCtx !== ctx) {
          newerCtx.terminalPromise.then(ctx.resolveTerminal, ctx.rejectTerminal);
          return;
        }
        const newerWaiter = parkedWaiters.get(ctx.runId);
        if (newerWaiter && newerWaiter.terminalPromise !== ctx.terminalPromise) {
          newerWaiter.terminalPromise.then(ctx.resolveTerminal, ctx.rejectTerminal);
          return;
        }
        try {
          const latestSnap = await journal.snapshot(ctx.runId);
          if (latestSnap?.terminal) {
            ctx.eventHub.catchUpAuthoritativeFacts(latestSnap.facts, latestSnap.version);
            ctx.resolveTerminal(latestSnap.terminal);
            return;
          }
          // Public waiters follow the journal even after the old driver has exited.
          if (latestSnap && latestSnap.writerEpoch > ctx.commitChannel.writerEpoch) return;
        } catch {
          if (ctx.superseded && sharedJournal) return;
        }
        ctx.rejectTerminal(err);
      };
      if (ctx.superseded || err instanceof StaleWriterEpochError) {
        await handleStaleWriterEpoch();
        return;
      }
      if (unmaterializedCheckpoint && err instanceof UnconfirmedJournalAppend &&
          err.attempt.entries.some(entry => entry.kind === "parked_state" && entry.state !== null)) {
        // A possibly committed wait must stay recoverable. Only proven absence permits failed-park compensation.
        if (activeRuns.get(ctx.runId) === ctx) activeRuns.delete(ctx.runId);
        ctx.rejectTerminal(err);
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (unmaterializedCheckpoint) {
        try {
          if (await finishTurn(await closeInterrupted(err))) return;
        } catch (matErr) {
          if (matErr instanceof StaleWriterEpochError) {
            await handleStaleWriterEpoch();
            return;
          }
        }
      }
      const fallbackParams: SealTerminalParams = ctx.closingTerminalParams ?? {
        nominalStatus: "failed",
        finalOutputText: lastAssistantText,
        error: err instanceof CapabilityMismatchError ? {
          code: err.code, message: msg,
          details: { modality: err.modality, model: err.model, zeroConsumption: err.zeroConsumption },
        } : {
          code: err instanceof JournalOperationFailure ? "journal_error" : "model_error",
          message: msg,
          ...(err instanceof JournalOperationFailure && err.cause instanceof Error && "code" in err.cause
            ? { details: { causeCode: String(err.cause.code) } } : {}),
        },
      };
      try {
        await sealIrrevocableTerminal(ctx, fallbackParams);
      } catch (sealErr) {
        if (ctx.superseded || sealErr instanceof StaleWriterEpochError) await handleStaleWriterEpoch();
        else ctx.rejectTerminal(sealErr);
      }
    } finally {
      activeDrivers.delete(ctx);
      if (!parkedAndExited) {
        ctx.driverExited = true;
      }
      ctx.activeScheduler = undefined;
      if (ctx.strategyScopeId) releaseProjection(ctx.spec, {
        runId: ctx.runId, branchId: ctx.branchId, scopeId: ctx.strategyScopeId,
      }, !!ctx.terminal);
      ctx.rearmDeadlineTimer = undefined;
      ctx.retainDeadline = undefined;
      notifyCancelPendingWaiters(ctx);
      deadlineTimer?.();
      stopExternalControlPoller();
    }
  };

  return { executeRunLoop };
}
