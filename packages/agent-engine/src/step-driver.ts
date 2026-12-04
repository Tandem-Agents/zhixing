import { openingInputIndex } from "./journal-state-reducer.js";
import { limitSettlementOutput } from "./tool-invocation-pipeline.js";
import { JournalStartFailure } from "./start-admission.js";
import crypto from "node:crypto";
import {
  isHardBudgetExceeded,
  prepareAndReserveAttemptBudget,
  settleAttemptBudgetAfterStream,
} from "./attempt-budget.js";
import type { SharedBudgetLineageCoordinator } from "./budget-lineage.js";
import {
  type UnclosedStepAcceptedJobsRef,
  type UnmaterializedCheckpointRef,
  driveResumedCheckpoint,
  materializeUnclosedStepAcceptedJobsOnFailure,
  materializeUnparkedStateOnFailure,
  parkDurableRunAndReleaseStack,
} from "./checkpoint-driver.js";
import { ExternalStateInvalidatedTerminalError } from "./commit-channel.js";
import {
  CapabilityMismatchError,
  ExecutionStartRefusedError,
  DurabilityRequiredError,
  StaleWriterEpochError,
  addNormalizedUsage,
  emptyNormalizedUsage,
  pickModelOrigin,
  type ApprovalTicketSpec,
  type ArtifactSpillPort,
  type AssistantTurnItem,
  type BudgetLease,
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
  type FrozenStepToolSnapshot,
  type JournalPort,
  type JournalRecord,
  type JournalRunSnapshot,
  type ModelPort,
  type NormalizedTokenUsage,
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
import { deepCloneAndFreeze, isDirectMemoryJournal } from "./memory-journal.js";
import {
  computeCompactionBasePrefixDigest,
  computeContinuationPrefixDigest,
  computeFrozenRequestUpperBoundTokens,
  computeModelOriginKey,
  estimateProjectedRequestTokens,
  requestContainsMediaParts,
  type ProjectedSendView,
} from "./projector.js";
import {
  type DurableRecoveryOrchestrator,
  computeFrozenToolSnapshot,
  type ReconstructedRunState,
} from "./recovery-orchestrator.js";
import { computeRetryDelayMs, sleepAbortable } from "./retry-and-budget.js";
import type { CommandReceiptStore, QueuedInput } from "./run-inbox.js";
import type { RunTreeCoordinator } from "./run-tree.js";
import { type ApprovalWaitOutcome, CausalToolScheduler } from "./scheduler.js";
import {
  canonicalJsonStringify,
  normalizeJsonSchemaDeterministically,
} from "./schema-validator.js";
import { consumeModelAttemptStream, racePromiseWithAbortSignal } from "./stream-consumer.js";

const DEFAULT_MAX_STEPS = 32;
const DEFAULT_MAX_MODEL_RETRIES = 2;
const DEFAULT_RETRY_BASE_MS = 100;
const DEFAULT_RETRY_MAX_MS = 5_000;
const DEFAULT_STEER_HANDOFF_GRACE_MS = 250;
const DEFAULT_BUDGET_REVOCATION_GRACE_MS = 15;
const MAX_TRANSIENT_SEAL_RETRIES = 2;

function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export function ingestDiscoveredToolsFromSettlement(
  settlement: ToolSettlementItem,
  discovered: Set<string>,
): void {
  if (settlement.toolName !== "tool_search" || settlement.isError) return;
  for (const part of settlement.content) {
    if (part.type === "text") {
      try {
        const parsed = JSON.parse(part.text) as { discoveredTools?: unknown };
        if (Array.isArray(parsed.discoveredTools)) {
          for (const name of parsed.discoveredTools) {
            if (typeof name === "string") discovered.add(name);
          }
        }
      } catch {
        // ignore non-JSON output
      }
    }
  }
}

export interface RunStepDriverDeps {
  readonly modelPort: ModelPort;
  readonly journal: JournalPort;
  readonly spillPort?: ArtifactSpillPort;
  readonly defaultLimits?: EngineRunSpec["limits"];
  readonly autoResumeParked: boolean;
  readonly activeRuns: Map<string, ActiveRunContext>;
  readonly parkedWaiters: Map<string, ParkedRunWaiter>;
  readonly activeDrivers: Set<ActiveRunContext>;
  readonly receipts: CommandReceiptStore;
  readonly budgetCoordinator: SharedBudgetLineageCoordinator;
  readonly runTree: RunTreeCoordinator;
  readonly recoveryOrchestrator: DurableRecoveryOrchestrator;
  readonly durableControlPlane: DurableControlPlane;
  readonly withRunControlLock: <T>(runId: string, fn: () => Promise<T>) => Promise<T>;
  readonly commitJournal: (
    ctx: ActiveRunContext,
    entries: readonly JournalRecord["entry"][],
  ) => Promise<number>;
  readonly isRunAborted: (ctx: ActiveRunContext) => boolean;
  readonly notifyCancelPendingWaiters: (ctx: ActiveRunContext) => void;
  readonly waitWhileCancelPending: (ctx: ActiveRunContext) => Promise<void>;
  readonly consumeBufferedApprovalLocked: (ctx: ActiveRunContext, requestId: string) => Promise<ApprovalWaitOutcome | undefined>;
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
  readonly resumeRun: (runId: string, parkedEpoch: number) => Promise<unknown>;
}

export function createRunStepDriver(deps: RunStepDriverDeps): {
  readonly executeRunLoop: (
    ctx: ActiveRunContext,
    resumedFrom?: ReconstructedRunState,
  ) => Promise<void>;
} {
  const {
    modelPort,
    journal,
    spillPort,
    defaultLimits,
    autoResumeParked,
    activeRuns,
    parkedWaiters,
    activeDrivers,
    receipts,
    budgetCoordinator,
    runTree,
    recoveryOrchestrator,
    durableControlPlane,
    withRunControlLock,
    commitJournal,
    isRunAborted,
    notifyCancelPendingWaiters,
    waitWhileCancelPending,
    consumeBufferedApprovalLocked,
    waitForApprovalDecision,
    sealAndCloseTerminalLocked,
    teardownForegroundChildren,
    sealIrrevocableTerminal,
    resumeRun,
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
    assistantTurn: AssistantTurnItem,
    rawSettlements: readonly ToolSettlementItem[],
    prefixEntries: readonly JournalRecord["entry"][] = [],
    opts?: {
      readonly catalogByName?: ReadonlyMap<string, EngineToolSpec>;
      readonly failClosedWithoutQueue?: boolean;
      readonly pendingTerminalAfterTurn?: DurablePendingTerminalAfterTurn | null;
      readonly onCommittedExtra?: () => void;
    },
  ): Promise<void> => {
    const committedSettlements: ToolSettlementItem[] = [];
    const entries: JournalRecord["entry"][] = [
      ...prefixEntries,
      ...(journal.isDurable && opts?.pendingTerminalAfterTurn !== undefined
        ? [{ kind: "pending_terminal_after_turn" as const, state: opts.pendingTerminalAfterTurn }]
        : []),
      { kind: "canonical", item: assistantTurn },
    ];
    for (const rawSettlement of rawSettlements) {
      const call = assistantTurn.blocks.find(b => b.type === "tool_call" && b.callKey === rawSettlement.callKey);
      const limit = call?.type === "tool_call" ? call.maxOutputBytes : undefined;
      const maxBytes = limit ?? opts?.catalogByName?.get(rawSettlement.toolName)?.maxOutputBytes;
      const capped = maxBytes === undefined ? rawSettlement : await limitSettlementOutput(rawSettlement, maxBytes, spillPort);
      const orderedSettlement: ToolSettlementItem = {
        ...capped,
        seq: ctx.commitChannel.nextSeq(),
      };
      entries.push(
        { kind: "canonical", item: orderedSettlement },
        {
          kind: "fact",
          event: {
            channel: "fact",
            runId: ctx.runId,
            seq: ctx.commitChannel.nextSeq(),
            version: 0,
            type: "tool_settled",
            settlement: orderedSettlement,
          },
        },
      );
    }
    if (opts?.failClosedWithoutQueue === true) {
      await ctx.commitChannel.commitEntries(entries, {
        onCanonical: (item) => {
          const frozen = deepCloneAndFreeze(item);
          ctx.items.push(frozen);
          if (frozen.kind === "tool_settlement") {
            committedSettlements.push(frozen);
          }
        },
        onCommitted: () => {
          ctx.settlements.push(...committedSettlements);
          opts.onCommittedExtra?.();
        },
      });
      return;
    }
    await ctx.commitChannel.commitKnownOutcome(entries, {
      onCanonical: (item) => {
        const frozen = deepCloneAndFreeze(item);
        ctx.items.push(frozen);
        if (frozen.kind === "tool_settlement") {
          committedSettlements.push(frozen);
        }
      },
      onCommitted: () => {
        ctx.settlements.push(...committedSettlements);
        opts?.onCommittedExtra?.();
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
    const baseDigest = computeCompactionBasePrefixDigest(ctx.items, candidate.cutBeforeSeq);
    const normalizedCandidate = {
      ...candidate,
      basePrefixDigest: candidate.basePrefixDigest || baseDigest,
    };
    const availableInputTokens =
      ctx.spec.target.contextWindow !== undefined
        ? ctx.spec.target.contextWindow - effectiveMaxOutputTokens
        : undefined;
    if (availableInputTokens !== undefined && availableInputTokens <= 0) {
      return false;
    }

    const check = ctx.projector.validateCompactionCandidate({
      items: ctx.items,
      branchId: ctx.branchId,
      basePrefixDigest: baseDigest,
      modelOriginKey: computeModelOriginKey(ctx.spec.target),
      policyRev,
      candidate: normalizedCandidate,
    });
    if (!check.valid) return false;

    if (availableInputTokens !== undefined) {
      const previewCheckpoint: CompactionCheckpointItem = {
        kind: "compaction_checkpoint",
        seq: ctx.commitChannel.nextSeqValue + 1,
        branchId: normalizedCandidate.branchId,
        basePrefixDigest: normalizedCandidate.basePrefixDigest,
        modelOriginKey: normalizedCandidate.modelOriginKey,
        policyRev: normalizedCandidate.policyRev,
        cutBeforeSeq: normalizedCandidate.cutBeforeSeq,
        summaryText: normalizedCandidate.summaryText,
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
          if (
            typeof raced.value === "number" &&
            Number.isFinite(raced.value) &&
            raced.value >= 0
          ) {
            candidateInputTokens = raced.value;
          } else if (isHardBudget) {
            return false;
          }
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

      if (candidateInputTokens > availableInputTokens) {
        return false;
      }
    }

    const checkpoint: CompactionCheckpointItem = {
      kind: "compaction_checkpoint",
      seq: ctx.commitChannel.nextSeq(),
      branchId: normalizedCandidate.branchId,
      basePrefixDigest: normalizedCandidate.basePrefixDigest,
      modelOriginKey: normalizedCandidate.modelOriginKey,
      policyRev: normalizedCandidate.policyRev,
      cutBeforeSeq: normalizedCandidate.cutBeforeSeq,
      summaryText: normalizedCandidate.summaryText,
    };
    const fact: FactEvent = {
      channel: "fact",
      runId: ctx.runId,
      seq: ctx.commitChannel.nextSeq(),
      version: 0,
      type: "compaction_adopted",
      checkpoint,
    };
    await commitJournal(ctx, [
      { kind: "canonical", item: checkpoint },
      { kind: "fact", event: fact },
    ]);
    return true;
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
    const visibilityPlan = ctx.spec.toolVisibilityStrategy
      ? ctx.spec.toolVisibilityStrategy.planVisibleTools({
          runId: ctx.runId,
          step,
          target: ctx.spec.target,
          catalog: ctx.catalog,
          catalogRev: ctx.catalogRev,
          previousCatalogRev,
          discoveredToolNames: ctx.discoveredTools,
        })
      : {
          catalogRev: ctx.catalogRev,
          visibleTools: [...ctx.catalog]
            .sort((a, b) => a.name.localeCompare(b.name, "en-US"))
            .map((tool): ProjectedToolDeclaration => ({
              name: tool.name,
              ...(tool.description !== undefined ? { description: tool.description } : {}),
              schema: modelPort.normalizeToolSchema
                ? modelPort.normalizeToolSchema(tool.schema)
                : normalizeJsonSchemaDeterministically(tool.schema),
              ...(tool.deferLoading ? { deferLoading: true } : {}),
            })),
        };

    const catalogByName = new Map<string, EngineToolSpec>();
    const metaToolNames = new Set<string>();
    const metaBatchWrapperNames = new Set<string>();
    for (const tool of ctx.catalog) {
      catalogByName.set(tool.name, tool);
    }
    if (visibilityPlan.metaTools) {
      for (const meta of visibilityPlan.metaTools) {
        catalogByName.set(meta.name, meta);
        metaToolNames.add(meta.name);
        if (meta.isBatchWrapper === true) {
          metaBatchWrapperNames.add(meta.name);
        }
        if (
          ctx.autoGrantStrategyMetaTools &&
          ctx.autoGrantDefaultGate &&
          !ctx.allToolsRevoked &&
          !ctx.revokedTools.has(meta.name)
        ) {
          ctx.autoGrantDefaultGate.grantTool(meta.name);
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
    const out: Record<string, FrozenStepToolSnapshot> = {};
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
    stagedInputs: readonly QueuedInput[],
  ): Promise<void> => {
    if (!ctx.spec.contextTransform?.beforeModelStep) return;
    const previewUserItems = ctx.inbox.buildPreviewUserItems(stagedInputs, step);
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
        if (
          !counted.aborted &&
          typeof counted.value === "number" &&
          Number.isFinite(counted.value) &&
          counted.value >= 0
        ) {
          initialEstimate = counted.value;
        }
      }
    } catch {
      // Fall back to canonical heuristic when preview projection hits capability mismatch (handled below).
    }
    const transformResult = await ctx.spec.contextTransform.beforeModelStep({
      runId: ctx.runId,
      step,
      branchId: ctx.branchId,
      basePrefixDigest: sha256Hex(canonicalJsonStringify(ctx.items)),
      target: ctx.spec.target,
      items: previewItemsBeforeTransform,
      policyRev,
      estimatedInputTokens: initialEstimate,
      contextWindow: ctx.spec.target.contextWindow,
    });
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
      runId: ctx.runId,
      attemptId,
      writerEpoch: ctx.commitChannel.writerEpoch,
      isDurableJournal: journal.isDurable,
      admitStart: journal.admitStart?.bind(journal),
      catalogByName,
      metaToolNames,
      metaBatchWrapperNames,
      getLiveToolSpec: (toolName) => ctx.catalog.find((t) => t.name === toolName),
      isToolRevoked: (toolName) => ctx.allToolsRevoked || ctx.revokedTools.has(toolName),
      isDispatchFenced: () =>
        ctx.cancelAccepted || ctx.deadlineExceeded || ctx.closingTerminalParams !== undefined,
      isHardBudgetExceeded: () =>
        !ctx.budgetAuthorityMissing && isHardBudgetExceeded(ctx.budgetLease.snapshot()),
      isCancelPending: () => ctx.cancelPendingCount > 0,
      waitForPendingCancel: () => waitWhileCancelPending(ctx),
      policyGate: ctx.policyGate,
      lockCoordinator: ctx.lockCoordinator,
      slotLimiter: ctx.slotLimiter,
      spillPort,
      abortSignal: ctx.abortController.signal,
      nextSeq: () => ctx.commitChannel.nextSeq(),
      writerLiveness: ctx.writerLiveness,
      ensureDomainLocksReconstructed: (domain) =>
        recoveryOrchestrator.ensureDomainLocksReconstructed(domain),
      releaseStackOnDurablePark: journal.isDurable && typeof journal.claimRun === "function",
      onLocalWriterActive: (callKey) =>
        recoveryOrchestrator.markLocalWriterActive(ctx.runId, callKey),
      onLocalWriterExited: (callKey) =>
        recoveryOrchestrator.unmarkLocalWriterActive(ctx.runId, callKey),
      tryConsumeBufferedApproval: (requestId) =>
        withRunControlLock(ctx.runId, () => consumeBufferedApprovalLocked(ctx, requestId)),
      onToolDispatched: async (info) => {
        const isAbortedBeforeDispatch = (): boolean =>
          Boolean(info.shouldAbort?.()) ||
          Boolean(info.abortSignal?.aborted) ||
          isRunAborted(ctx);
        if (isAbortedBeforeDispatch()) {
          return;
        }
        const fact: FactEvent = {
          channel: "fact",
          runId: ctx.runId,
          seq: ctx.commitChannel.nextSeq(),
          version: 0,
          type: "tool_dispatched",
          callKey: info.callKey,
          dispatchPermit: info.dispatchPermit,
          toolName: info.toolName,
          ...(info.isMetaWrapper ? { isMetaWrapper: true } : {}),
          effectClass: info.effectClass,
          targetResources: info.targetResources,
          writerEpoch: ctx.commitChannel.writerEpoch,
          effectIdempotencyKey: info.effectIdempotencyKey,
        };
        const entries: JournalRecord["entry"][] = [];
        if (!isDirectMemoryJournal(journal)) {
          entries.push({
            kind: "dispatch_intent",
            callKey: info.callKey,
            ...(info.providerCallId ? { providerCallId: info.providerCallId } : {}),
            ...(info.sourceIndex !== undefined ? { sourceIndex: info.sourceIndex } : {}),
            toolName: info.toolName,
            ...(info.toolVersion ? { toolVersion: info.toolVersion } : {}),
            effectClass: info.effectClass,
            effectIdempotencyKey: info.effectIdempotencyKey,
            argsDigest: info.argsDigest ?? "",
            ...(info.args ? { args: info.args } : {}),
            targetResources: info.targetResources,
            conflictDomain: info.conflictDomain ?? catalogByName.get(info.toolName)?.conflictDomain ?? "*",
            ...(info.terminateAfterCall ? { terminateAfterCall: true } : {}),
            ...(info.isMetaWrapper ? {
              isMetaWrapper: true, effectOutcome: "committed", writerLiveness: "terminated_verified",
            } : {
              ...(info.expectedResourceVersion !== undefined
                ? { expectedResourceVersion: info.expectedResourceVersion } : {}),
              ...(info.dispatchPermit ? { dispatchPermit: info.dispatchPermit } : {}),
              effectOutcome: "pending", writerLiveness: "alive",
            }),
          });
        }
        const tracksWriter = !info.isMetaWrapper && info.effectClass !== "pure_read";
        if (tracksWriter) ctx.writerLiveness.markDispatchedUnbound(info.callKey, info.dispatchPermit);
        entries.push({ kind: "fact", event: fact });
        const res = await ctx.commitChannel.commitEntries(entries, { abortIf: isAbortedBeforeDispatch });
        if (!res.committed && tracksWriter) ctx.writerLiveness.recordLocalStoppedNoJob(info.callKey);
      },
      ...(journal.isDurable ? {
        persistBatchPlan: async (callKey: string, batchPlan: import("./contracts.js").NestedBatchPlan, incrementalBatchPlan?: true) => {
          await commitJournal(ctx, [{kind: "writer_state_update", callKey, batchPlan,...(incrementalBatchPlan ? {incrementalBatchPlan} : {})}]);
        },
      } : {}),
      onWriterStateUpdated: async (update) => {
        if (!journal.isDurable) return;
        try {
          await ctx.commitChannel.commitKnownOutcome([
            {
              kind: "writer_state_update",
              callKey: update.callKey,
              ...(update.jobId ? { jobId: update.jobId } : {}),
              ...(update.effectOutcome ? { effectOutcome: update.effectOutcome } : {}),
              ...(update.writerLiveness ? { writerLiveness: update.writerLiveness } : {}),
              ...(update.finalCommitEpochFenced !== undefined
                ? { finalCommitEpochFenced: update.finalCommitEpochFenced }
                : {}),
              ...(update.settledSnapshot ? { settledSnapshot: update.settledSnapshot } : {}),
            },
          ]);
        } catch {
          // Retained in commitChannel pending outcomes; flushed before step commit or terminal seal.
        }
      },
      onToolSettled: async (settlement) => {
        ingestDiscoveredToolsFromSettlement(settlement, ctx.discoveredTools);
      },
      onNestedToolSettled: async (settlement) => {
        const fact: FactEvent = {
          channel: "fact",
          runId: ctx.runId,
          seq: ctx.commitChannel.nextSeq(),
          version: 0,
          type: "tool_settled",
          settlement,
        };
        try {
          await ctx.commitChannel.commitKnownOutcome([{ kind: "fact", event: fact }]);
        } catch {
          // Retained in commitChannel pending outcomes; flushed before step commit or terminal seal.
        }
      },
      onToolProgress: (callKey, delta) => {
        ctx.eventHub.publishProgress({
          channel: "progress",
          runId: ctx.runId,
          type: "tool_progress",
          callKey,
          delta,
        });
      },
      onApprovalRequested: async (ticket) => {
        const fact: FactEvent = {
          channel: "fact",
          runId: ctx.runId,
          seq: ctx.commitChannel.nextSeq(),
          version: 0,
          type: "approval_requested",
          ticket,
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
        await commitJournal(ctx, [{ kind: "fact", event: fact }]);
      },
      waitForApprovalDecision: (ticket, signal) => waitForApprovalDecision(ctx, ticket, signal),
    });

  const executeRunLoop = async (
    ctx: ActiveRunContext,
    resumedFrom?: ReconstructedRunState,
  ): Promise<void> => {
    activeDrivers.add(ctx);
    const deadlineMs = ctx.spec.limits?.deadlineMs ?? defaultLimits?.deadlineMs;
    const limits = {
      maxSteps: ctx.spec.limits?.maxSteps ?? defaultLimits?.maxSteps ?? DEFAULT_MAX_STEPS,
      maxModelRetriesPerStep:
        ctx.spec.limits?.maxModelRetriesPerStep ??
        defaultLimits?.maxModelRetriesPerStep ??
        DEFAULT_MAX_MODEL_RETRIES,
      retryBaseDelayMs:
        ctx.spec.limits?.retryBaseDelayMs ??
        defaultLimits?.retryBaseDelayMs ??
        DEFAULT_RETRY_BASE_MS,
      retryMaxDelayMs:
        ctx.spec.limits?.retryMaxDelayMs ?? defaultLimits?.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_MS,
      steerHandoffGraceMs: Math.max(
        0,
        ctx.spec.limits?.steerHandoffGraceMs ??
          defaultLimits?.steerHandoffGraceMs ??
          DEFAULT_STEER_HANDOFF_GRACE_MS,
      ),
      budgetRevocationGraceMs: Math.max(
        0,
        ctx.spec.limits?.budgetRevocationGraceMs ??
          defaultLimits?.budgetRevocationGraceMs ??
          DEFAULT_BUDGET_REVOCATION_GRACE_MS,
      ),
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

    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const armOrResetDeadlineTimer = (targetDeadlineAtMs: number): void => {
      if (deadlineTimer !== undefined) {
        clearTimeout(deadlineTimer);
        deadlineTimer = undefined;
      }
      if (ctx.commitChannel.closed || ctx.cancelAccepted) return;
      const remainingMs = targetDeadlineAtMs - Date.now();
      if (remainingMs <= 0) {
        ctx.deadlineExceeded = true;
        ctx.abortController.abort(new DOMException("Run deadline exceeded", "AbortError"));
        return;
      }
      deadlineTimer = setTimeout(() => {
        if (!ctx.commitChannel.closed && !ctx.cancelAccepted) {
          ctx.deadlineExceeded = true;
          ctx.abortController.abort(new DOMException("Run deadline exceeded", "AbortError"));
        }
      }, remainingMs);
      deadlineTimer.unref?.();
    };
    ctx.rearmDeadlineTimer = armOrResetDeadlineTimer;

    const effectiveInitialDeadline = getEffectiveDeadlineAtMs();
    if (effectiveInitialDeadline !== undefined) {
      armOrResetDeadlineTimer(effectiveInitialDeadline);
    }

    const stopExternalControlPoller = durableControlPlane.startExternalControlPoller(ctx);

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
                parkedState: {
                  step: ift.step,
                  attemptId: ift.attemptId,
                  lastAssistantText: ift.lastAssistantText,
                  origin: ift.origin,
                  stopReason: ift.stopReason,
                  assistantBlocks: ift.assistantBlocks,
                  ...(ift.usage ? { usage: ift.usage } : {}),
                  ...(ift.continuationToken ? { continuationToken: ift.continuationToken } : {}),
                  completedSettlements: [],
                  unconfirmedEffects: [...resumedFrom.unconfirmedEffects],
                  pendingApprovals: [],
                  pendingExternalJobs: [],
                  deferredCalls: [],
                  isConvergenceStep: ift.isConvergenceStep,
                  hardBudgetExceededAfterSettle: ift.hardBudgetExceededAfterSettle,
                  stepToolSnapshots: ift.stepToolSnapshots,
                },
                extraEntries: [],
                consumedCommandIds: [],
              };
            },
          }
        : undefined;
    let unclosedStepAcceptedJobs: UnclosedStepAcceptedJobsRef | undefined;

    const parkRunAndRelease = async (
      parkedState: DurableParkedRunState,
      extraEntries: readonly JournalRecord["entry"][] = [],
    ): Promise<void> => {
      await parkDurableRunAndReleaseStack({
        ctx,
        parkedState,
        extraEntries,
        activeRuns,
        parkedWaiters,
        autoResumeParked,
        withRunControlLock,
        commitJournal: (c, entries) => commitJournal(c, entries),
        resumeRun,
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
            | { readonly action: "teardown_children" }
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
            if (
              runTree.hasUnstoppedPendingSpawns(ctx.runId) ||
              runTree.getForegroundChildren(ctx.runId).length > 0
            ) {
              return { action: "teardown_children" };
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
        if (turnEndOutcome.action === "teardown_children") {
          await teardownForegroundChildren(ctx, "Parent run completed");
          if (ctx.unconfirmedEffects.length > 0) {
            await sealIrrevocableTerminal(ctx, {
              nominalStatus: "completed",
              finalOutputText: lastAssistantText,
            });
            return true;
          }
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

    try {
      if (resumedFrom) {
        const resumeOutcome = await driveResumedCheckpoint({
          ctx,
          resumedFrom,
          maxSteps: limits.maxSteps,
          isDurableJournal: journal.isDurable,
          spillPort,
          recoveryOrchestrator,
          receipts,
          isRunAborted,
          buildStepCatalogAndVisibility,
          collectStepCatalogSnapshots,
          createAttemptScheduler,
          ingestDiscoveredToolsFromSettlement,
          commitJournal: (c, entries) => commitJournal(c, entries),
          commitTurnAndSettlements,
          setUnmaterializedCheckpoint: (ref) => {
            unmaterializedCheckpoint = ref;
          },
          setLastAssistantText: (text) => {
            lastAssistantText = text;
          },
          getLastAssistantText: () => lastAssistantText,
          parkRun: parkRunAndRelease,
          sealIrrevocableTerminal: async (params) => {
            await sealIrrevocableTerminal(ctx, params);
          },
          sealForAbortOrDeadline,
          trySealNaturalCompletedUnlessPendingInbox,
        });
        if (resumeOutcome === "parked" || resumeOutcome === "sealed") {
          return;
        }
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
        ctx.inbox.beginStep(isConvergenceStep);

        let stagedInputs = await ctx.inbox.peekStagedInputsForStep();
        const policyRev = ctx.policyGate.policyRev?.() ?? "policy-rev-1";
        const effectiveMaxOutputTokens = Math.min(
          ctx.spec.maxOutputTokens ?? ctx.spec.target.maxOutputTokens ?? 4096,
          ctx.spec.target.maxOutputTokens ?? Number.MAX_SAFE_INTEGER,
        );

        const { visibilityPlan, catalogByName, metaToolNames, metaBatchWrapperNames } =
          buildStepCatalogAndVisibility(ctx, step, previousCatalogRev);
        previousCatalogRev = visibilityPlan.catalogRev;

        await runBeforeModelStepTransform(
          ctx,
          step,
          policyRev,
          effectiveMaxOutputTokens,
          isConvergenceStep,
          visibilityPlan,
          stagedInputs,
        );

        const projectCurrentStepView = (staged: readonly QueuedInput[]): ProjectedSendView => {
          const itemsForProjection =
            staged.length > 0
              ? [...ctx.items, ...ctx.inbox.buildPreviewUserItems(staged, step)]
              : ctx.items;
          const activeProjector = staged.length > 0 ? ctx.projector.clone() : ctx.projector;
          return activeProjector.project({
            branchId: ctx.branchId,
            items: itemsForProjection,
            target: ctx.spec.target,
            catalogRev: visibilityPlan.catalogRev,
            policyRev,
            modelPort,
            lossyModalityPolicy: ctx.spec.lossyModalityPolicy ?? "reject",
            systemPrompt: ctx.spec.systemPrompt,
            disableContinuation: ctx.inbox.forceFullReplay,
          });
        };

        let projected: ProjectedSendView;
        try {
          projected = projectCurrentStepView(stagedInputs);
        } catch (err) {
          if (err instanceof CapabilityMismatchError) {
            await sealIrrevocableTerminal(ctx, {
              nominalStatus: "failed",
              finalOutputText: lastAssistantText,
              error: {
                code: "capability_mismatch",
                message: err.message,
                details: {
                  modality: err.modality,
                  model: err.model,
                  zeroConsumption: true,
                },
              },
            });
            return;
          }
          throw err;
        }

        let stepOverflowRetried = false;
        let retryIndex = 0;

        while (true) {
          if (isRunAborted(ctx)) {
            await sealForAbortOrDeadline();
            return;
          }

          const attemptId =
            ctx.commitChannel.writerEpoch > 1
              ? `${ctx.runId}:e${ctx.commitChannel.writerEpoch}:step-${step}:try-${retryIndex}`
              : `${ctx.runId}:step-${step}:try-${retryIndex}`;
          const attemptTracker = ctx.inbox.beginAttempt(attemptId, step);
          const toolChoice = isConvergenceStep
            ? ("none" as const)
            : visibilityPlan.visibleTools.length > 0
              ? ("auto" as const)
              : undefined;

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

          const stepInitialBudgetLease = ctx.budgetLease;
          const resolveLiveAttemptBudgetLease = async (
            targetAttemptId: string,
          ): Promise<BudgetLease> => {
            if (
              journal.isDurable &&
              (ctx.parentRunId !== undefined || ctx.appliedDetachedTransferId !== undefined)
            ) {
              const seenWalk = new Set<string>();
              let curRunId: string | undefined = ctx.runId;
              while (curRunId && !seenWalk.has(curRunId)) {
                seenWalk.add(curRunId);
                const curSnap: JournalRunSnapshot | undefined =
                  await budgetCoordinator.readLineageSnapshot(curRunId, true);
                if (!curSnap) break;
                const curProm = [...curSnap.facts]
                  .reverse()
                  .find(
                    (f): f is Extract<FactEvent, { type: "subrun_promoted_to_background" }> =>
                      f.type === "subrun_promoted_to_background",
                  );
                if (curProm) {
                  const isAttemptPreDetach =
                    curProm.preDetachAttemptIds?.includes(targetAttemptId) === true;
                  if (curSnap.runId === ctx.runId) {
                    if (ctx.appliedDetachedTransferId !== curProm.transferId) {
                      await durableControlPlane.syncActiveRunWithExternalJournal(ctx, curSnap);
                    }
                    return isAttemptPreDetach
                      ? (ctx.preDetachBudgetLeaseByTransferId.get(curProm.transferId) ??
                          stepInitialBudgetLease)
                      : ctx.budgetLease;
                  }
                  if (ctx.appliedDetachedTransferId !== curProm.transferId) {
                    const ancActive = activeRuns.get(curSnap.runId);
                    if (ancActive && ancActive.appliedDetachedTransferId !== curProm.transferId) {
                      await durableControlPlane.syncActiveRunWithExternalJournal(
                        ancActive,
                        curSnap,
                      );
                    }
                    if (ctx.appliedDetachedTransferId !== curProm.transferId) {
                      await withRunControlLock(ctx.runId, async () => {
                        if (ctx.appliedDetachedTransferId === curProm.transferId) return;
                        const selfSnap = await budgetCoordinator.readLineageSnapshot(
                          ctx.runId,
                          true,
                        );
                        if (!selfSnap) return;
                        const ownLinkSlice = runTree.getSubRunLink(ctx.runId)?.ownBudgetSlice;
                        const selfBudgetSnap = ctx.budgetLease.snapshot();
                        const ownSliceOverride =
                          ownLinkSlice ??
                          (selfBudgetSnap.maxTotalTokens !== undefined ||
                          selfBudgetSnap.maxCostMicros !== undefined
                            ? {
                                ...(selfBudgetSnap.maxTotalTokens !== undefined
                                  ? { maxTotalTokens: selfBudgetSnap.maxTotalTokens }
                                  : {}),
                                ...(selfBudgetSnap.maxCostMicros !== undefined
                                  ? { maxCostMicros: selfBudgetSnap.maxCostMicros }
                                  : {}),
                              }
                            : undefined);
                        const hydrated = await budgetCoordinator.hydrateRunBudgetLease({
                          runId: ctx.runId,
                          snap: selfSnap,
                          activeWriterEpoch: ctx.commitChannel.writerEpoch,
                          excludePendingAttemptId: targetAttemptId,
                          ...(ownSliceOverride ? { ownSliceOverride } : {}),
                        });
                        if (!ctx.preDetachBudgetLeaseByTransferId.has(curProm.transferId)) {
                          ctx.preDetachBudgetLeaseByTransferId.set(
                            curProm.transferId,
                            ctx.budgetLease,
                          );
                        }
                        ctx.budgetLease = hydrated.budgetLease;
                        ctx.appliedDetachedTransferId = curProm.transferId;
                        const descLink = runTree.getSubRunLink(ctx.runId);
                        if (descLink) {
                          descLink.childLease = hydrated.budgetLease;
                        }
                      });
                    }
                  }
                  return isAttemptPreDetach
                    ? (ctx.preDetachBudgetLeaseByTransferId.get(curProm.transferId) ??
                        stepInitialBudgetLease)
                    : ctx.budgetLease;
                }
                curRunId = curSnap.parentRunId;
              }
            }
            return ctx.budgetLease;
          };

          const budgetRes = await prepareAndReserveAttemptBudget({
            runId: ctx.runId,
            attemptId,
            spec: ctx.spec,
            projected,
            visibilityPlan,
            toolChoice,
            effectiveMaxOutputTokens,
            modelPort,
            budgetLease: ctx.budgetLease,
            resolveBudgetLease: resolveLiveAttemptBudgetLease,
            commitChannel: ctx.commitChannel,
            runAbortSignal: ctx.abortController.signal,
            isRunAborted: () => isRunAborted(ctx),
            getEffectiveBudgetRevocationGraceMs,
            onBeforeExitCleanup: () => ctx.inbox.cleanupAttemptBeforeStream(attemptId),
            persistBudgetIntents: journal.isDurable,
          });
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

          const { attemptAbort, detach: detachAttemptAbort, alreadyAborted } =
            ctx.inbox.attachAttemptAbort(ctx.abortController.signal);
          if (alreadyAborted) {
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
          const attemptStagedInputs: readonly QueuedInput[] = [...stagedInputs];
          let itemsLenBeforeAttempt = ctx.items.length;

          const streamResult = await consumeModelAttemptStream({
            admitStart: journal.admitStart?.bind(journal),
            writerEpoch: ctx.commitChannel.writerEpoch,
            runId: ctx.runId,
            attemptId,
            target: ctx.spec.target,
            systemPrompt: ctx.spec.systemPrompt,
            messages: projected.messages,
            tools: visibilityPlan.visibleTools,
            toolChoice,
            maxOutputTokens: effectiveMaxOutputTokens,
            temperature: ctx.spec.temperature,
            stopSequences: ctx.spec.stopSequences,
            continuationToken: projected.continuationToken,
            inlineToolDeltas: visibilityPlan.inlineToolDeltas,
            modelPort,
            attemptAbortSignal: attemptAbort.signal,
            isRunAborted: () => isRunAborted(ctx) || attemptAbort.signal.aborted,
            isConvergenceStep,
            exposeRawReasoningProgress: ctx.spec.exposeRawReasoningProgress === true,
            scheduler,
            eventHub: ctx.eventHub,
            onPositiveRemoteDelivery: () =>
              ctx.inbox.commitStagedInputsOnDelivery({
                attemptStagedInputs,
                step,
                onStagedSpliced: () => {
                  stagedInputs = [];
                },
                onAfterCommit: () => {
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
                },
              }),
          });

          ctx.inbox.finishAttemptStream(
            attemptId,
            attemptTracker,
            Boolean(
              streamResult.streamErrorFrame ||
                !streamResult.receivedTurnEnd ||
                attemptAbort.signal.aborted,
            ),
            detachAttemptAbort,
          );

          const startRefusal = !streamResult.streamStarted && streamResult.streamErrorFrame?.error instanceof ExecutionStartRefusedError
            ? streamResult.streamErrorFrame.error : undefined;
          if (startRefusal?.reason === "cancelled_before_dispatch" && !isRunAborted(ctx)) {
            await durableControlPlane.syncActiveRunWithExternalJournal(ctx);
          }
          const computeTurnContinuationToken = (
            blocks: AssistantTurnItem["blocks"],
            usage: NormalizedTokenUsage | undefined,
            allowContinuation: boolean,
            turnSeq: number,
          ): AssistantTurnItem["continuationToken"] => {
            if (!streamResult.responseId || !allowContinuation) return undefined;
            const tempTurn: AssistantTurnItem = {
              kind: "assistant_turn",
              seq: turnSeq,
              attemptId,
              origin: pickModelOrigin(ctx.spec.target),
              blocks,
              stopReason: streamResult.stopReason,
              ...(usage ? { usage } : {}),
            };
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
              tempTurn,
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
                nextFullMessages,
              ),
              compactionSeq: projected.activeCompactionSeq,
            };
          };

          const preSettleTurnText =
            streamResult.turnText.length > 0 ? streamResult.turnText : lastAssistantText;
          const preSettleTurnComplete =
            streamResult.stopReason === "tool_use" ||
            streamResult.stopReason === "end_turn" ||
            streamResult.stopReason === "stop_sequence";
          const hasPendingNativeSteer =
            attemptTracker.pendingHandoffs.size > 0 ||
            (attemptTracker.hadInFlightSteerAttempt && attemptTracker.unconfirmedSteerCount > 0);
          const mayRunAfterTextOnlyTurn =
            !isConvergenceStep &&
            !scheduler.hasActiveSlots &&
            preSettleTurnComplete &&
            streamResult.turnText.length > 0 &&
            ctx.spec.contextTransform?.afterTextOnlyTurn !== undefined;
          const preSettleClosedSnap =
            journal.isDurable && streamResult.receivedTurnEnd && !streamResult.streamErrorFrame
              ? scheduler.peekClosedTurnCallsSnapshot()
              : undefined;
          const preSettleToolSnapshots = preSettleClosedSnap
            ? collectStepCatalogSnapshots(catalogByName, metaToolNames, metaBatchWrapperNames)
            : undefined;
          const preSettleBlocks = preSettleClosedSnap
            ? streamResult.assembleBlocks(preSettleClosedSnap.toolCalls)
            : undefined;
          let cachedPreSettleCont: AssistantTurnItem["continuationToken"] | undefined;
          let hasCachedPreSettleCont = false;
          let inFlightTurnPersistedUnlocked = false;

          let settlementRes: Awaited<ReturnType<typeof settleAttemptBudgetAfterStream>>;
          try {
            settlementRes = await settleAttemptBudgetAfterStream({
              runId: ctx.runId,
              attemptId,
              pricing: ctx.spec.pricing,
              budgetLease: budgetRes.boundBudgetLease,
              reconciler: budgetRes.reconciler,
              reservation: budgetRes.reservation,
              streamStarted: streamResult.streamStarted,
              remoteDelivered: streamResult.remoteDelivered,
              provenUndelivered: streamResult.provenUndelivered,
              receivedTurnEnd: streamResult.receivedTurnEnd,
              attemptUsage: streamResult.attemptUsage,
              commitChannel: ctx.commitChannel,
              persistBudgetIntents: journal.isDurable,
              ...(preSettleClosedSnap && preSettleBlocks && preSettleToolSnapshots
                ? {
                    buildInFlightTurnState: ({
                      usageDelta: settledUsageDelta,
                      hardBudgetExceededAfterSettle: exceededNow,
                      isPreSettleAnchor,
                    }): DurableInFlightTurnState => {
                      const effectiveTurnUsage = streamResult.attemptUsage ?? settledUsageDelta;
                      const preCont = hasCachedPreSettleCont
                        ? cachedPreSettleCont
                        : computeTurnContinuationToken(preSettleBlocks, effectiveTurnUsage, true, 0);
                      cachedPreSettleCont = preCont;
                      hasCachedPreSettleCont = true;
                      const canUnlockInSingleCommit =
                        !isPreSettleAnchor &&
                        preSettleTurnComplete &&
                        !exceededNow &&
                        !isConvergenceStep &&
                        !hasPendingNativeSteer &&
                        !mayRunAfterTextOnlyTurn &&
                        !isRunAborted(ctx);
                      if (canUnlockInSingleCommit) {
                        inFlightTurnPersistedUnlocked = true;
                      }
                      return {
                        step,
                        attemptId,
                        lastAssistantText: preSettleTurnText,
                        turnText: streamResult.turnText,
                        origin: pickModelOrigin(ctx.spec.target),
                        stopReason: streamResult.stopReason,
                        assistantBlocks: preSettleBlocks,
                        ...(effectiveTurnUsage ? { usage: effectiveTurnUsage } : {}),
                        ...(preCont ? { continuationToken: preCont } : {}),
                        ...(isConvergenceStep ? { isConvergenceStep: true } : {}),
                        budgetSettled: !isPreSettleAnchor,
                        ...(exceededNow ? { hardBudgetExceededAfterSettle: true } : {}),
                        mutationsUnlocked: canUnlockInSingleCommit,
                        stepToolSnapshots: preSettleToolSnapshots,
                        ...(Object.keys(preSettleClosedSnap.invalidCallErrors).length > 0
                          ? { invalidCallErrors: preSettleClosedSnap.invalidCallErrors }
                          : {}),
                      };
                    },
                  }
                : {}),
            });
          } catch (settleErr) {
            if (settleErr instanceof StaleWriterEpochError) {
              throw settleErr;
            }
            if (
              streamResult.remoteDelivered ||
              streamResult.receivedTurnEnd ||
              streamResult.attemptUsage !== undefined
            ) {
              if (streamResult.turnText.length > 0) {
                lastAssistantText = streamResult.turnText;
              }
              const knownUsage: NormalizedTokenUsage = streamResult.attemptUsage
                ? streamResult.attemptUsage
                : { ...emptyNormalizedUsage(), authoritative: false };
              ctx.totalUsage = addNormalizedUsage(ctx.totalUsage, knownUsage);
              const failedSettleSched = await scheduler.finalizeStep(false, "dispatch_failed");
              if (ctx.activeScheduler === scheduler) ctx.activeScheduler = undefined;
              ctx.unconfirmedEffects.push(...failedSettleSched.unconfirmedEffects);
              const failedSettleTurn: AssistantTurnItem = {
                kind: "assistant_turn",
                seq: ctx.commitChannel.nextSeq(),
                attemptId,
                origin: pickModelOrigin(ctx.spec.target),
                blocks: streamResult.assembleBlocks(failedSettleSched.toolCalls),
                stopReason: streamResult.receivedTurnEnd ? streamResult.stopReason : "interrupted",
                usage: knownUsage,
              };
              const conservativeIntentExtras: JournalRecord["entry"][] = journal.isDurable
                ? [
                    {
                      kind: "budget_intent",
                      attemptId,
                      estimatedInputTokens: Math.max(0, budgetRes.reservation.reservedTokens),
                      effectiveMaxOutputTokens: 0,
                      reservedTokens: budgetRes.reservation.reservedTokens,
                      ...(budgetRes.reservation.reservedCostMicros !== undefined
                        ? { reservedCostMicros: budgetRes.reservation.reservedCostMicros }
                        : {}),
                      ...(streamResult.attemptUsage
                        ? {
                            actualTokens:
                              streamResult.attemptUsage.totalInputTokens +
                              streamResult.attemptUsage.outputTokens,
                            ...(streamResult.attemptUsage.costMicros !== undefined
                              ? { actualCostMicros: streamResult.attemptUsage.costMicros }
                              : {}),
                          }
                        : {}),
                      writerEpoch: ctx.commitChannel.writerEpoch,
                      status: "reserved",
                    },
                  ]
                : [];
              try {
                await commitTurnAndSettlements(
                  ctx,
                  failedSettleTurn,
                  failedSettleSched.settlements,
                  conservativeIntentExtras,
                  {
                    pendingTerminalAfterTurn: {
                      reason: "failed_after_turn",
                      errorMessage:
                        settleErr instanceof Error ? settleErr.message : String(settleErr),
                    },
                  },
                );
              } catch (persistErr) {
                if (persistErr instanceof StaleWriterEpochError) {
                  throw persistErr;
                }
              }
            }
            throw settleErr;
          }
          if (settlementRes.usageDelta) {
            ctx.totalUsage = addNormalizedUsage(ctx.totalUsage, settlementRes.usageDelta);
          }
          // Unsent reservations have been settled. Keep storage and stale-writer failures on the run-level path.
          if (!streamResult.streamStarted && streamResult.streamErrorFrame && !startRefusal) {
            throw streamResult.streamErrorFrame.error;
          }
          const { hardBudgetExceededAfterSettle } = settlementRes;

          const { unconfirmedSteerHandoff } = await ctx.inbox.convergeAttemptHandoffs({
            attemptId,
            tracker: attemptTracker,
            canWait: !isRunAborted(ctx),
            deadlineAtMs: getEffectiveDeadlineAtMs(),
            steerHandoffGraceMs: limits.steerHandoffGraceMs,
            runAbortSignal: ctx.abortController.signal,
          });

          ctx.inbox.noteAttemptCompletedCleanly({
            remoteDelivered: streamResult.remoteDelivered,
            receivedTurnEnd: streamResult.receivedTurnEnd,
            hasStreamError: streamResult.streamErrorFrame !== undefined,
            usedContinuationToken: projected.continuationToken !== undefined,
            unconfirmedSteerHandoff,
          });

          if (streamResult.streamErrorFrame || !streamResult.receivedTurnEnd) {
            const abortedSched = await scheduler.finalizeStep(
              false,
              hardBudgetExceededAfterSettle ? "budget_exceeded" : undefined,
            );
            if (ctx.activeScheduler === scheduler) ctx.activeScheduler = undefined;
            ctx.unconfirmedEffects.push(...abortedSched.unconfirmedEffects);
            if (abortedSched.fatalDispatchError instanceof StaleWriterEpochError) {
              throw abortedSched.fatalDispatchError;
            }

            if (abortedSched.settlements.length > 0 || abortedSched.fatalDispatchError !== undefined) {
              const interruptedTurn: AssistantTurnItem = {
                kind: "assistant_turn",
                seq: ctx.commitChannel.nextSeq(),
                attemptId,
                origin: pickModelOrigin(ctx.spec.target),
                blocks: streamResult.assembleBlocks(abortedSched.toolCalls),
                stopReason: "interrupted",
                ...(streamResult.attemptUsage ? { usage: streamResult.attemptUsage } : {}),
              };
              try {
                await commitTurnAndSettlements(
                  ctx,
                  interruptedTurn,
                  abortedSched.settlements,
                  [],
                  abortedSched.fatalDispatchError !== undefined
                    ? {
                        pendingTerminalAfterTurn: {
                          reason: "failed_after_turn",
                          errorMessage:
                            abortedSched.fatalDispatchError instanceof Error
                              ? abortedSched.fatalDispatchError.message
                              : String(abortedSched.fatalDispatchError),
                        },
                      }
                    : undefined,
                );
              } catch (commitErr) {
                if (commitErr instanceof StaleWriterEpochError) {
                  throw commitErr;
                }
              }
            }
            if (abortedSched.fatalDispatchError !== undefined) {
              throw abortedSched.fatalDispatchError;
            }

            if (isRunAborted(ctx)) {
              await sealForAbortOrDeadline();
              return;
            }
            if (hardBudgetExceededAfterSettle) {
              await sealIrrevocableTerminal(ctx, {
                nominalStatus: "limit_exceeded",
                finalOutputText: lastAssistantText,
                error: {
                  code: "budget_exceeded",
                  message: "Usage exceeded hard budget cap.",
                },
              });
              return;
            }
            if (ctx.inbox.consumeSteerPreempted()) {
              break;
            }

            if (
              streamResult.streamErrorFrame?.contextOverflow === true &&
              !stepOverflowRetried &&
              ctx.spec.contextTransform?.onContextOverflow
            ) {
              stepOverflowRetried = true;
              const cand = await ctx.spec.contextTransform.onContextOverflow({
                runId: ctx.runId,
                step,
                branchId: ctx.branchId,
                basePrefixDigest: sha256Hex(canonicalJsonStringify(ctx.items)),
                target: ctx.spec.target,
                items: ctx.items,
                policyRev,
                estimatedInputTokens: projected.estimatedInputTokens,
                contextWindow: ctx.spec.target.contextWindow,
              });
              const stagedForOverflow = await ctx.inbox.peekStagedInputsForStep();
              if (
                cand &&
                (await tryAdoptCompaction(ctx, cand, policyRev, effectiveMaxOutputTokens, {
                  visibilityPlan,
                  stagedUserItems: ctx.inbox.buildPreviewUserItems(stagedForOverflow, step),
                  isConvergenceStep,
                }))
              ) {
                stagedInputs = stagedForOverflow;
                projected = projectCurrentStepView(stagedInputs);
                retryIndex += 1;
                continue;
              }
              await sealIrrevocableTerminal(ctx, {
                nominalStatus: "limit_exceeded",
                finalOutputText: lastAssistantText,
                error: {
                  code: "context_overflow",
                  message: streamResult.streamErrorFrame.error.message,
                },
              });
              return;
            }

            const canRetry =
              streamResult.streamErrorFrame?.retryable === true &&
              !scheduler.hasActiveSlots &&
              retryIndex < limits.maxModelRetriesPerStep;

            if (canRetry) {
              const plan = computeRetryDelayMs({
                retryIndex,
                retryAfterMs: streamResult.streamErrorFrame?.retryAfterMs,
                baseDelayMs: limits.retryBaseDelayMs,
                maxDelayMs: limits.retryMaxDelayMs,
                deadlineAtMs: getEffectiveDeadlineAtMs(),
                nowMs: Date.now(),
              });
              if (plan.allowed) {
                try {
                  await sleepAbortable(plan.delayMs, ctx.abortController.signal);
                } catch {
                  await sealForAbortOrDeadline();
                  return;
                }
                stagedInputs = await ctx.inbox.peekStagedInputsForStep();
                if (
                  ctx.items.length !== itemsLenBeforeAttempt ||
                  stagedInputs.length > 0 ||
                  ctx.inbox.forceFullReplay
                ) {
                  projected = projectCurrentStepView(stagedInputs);
                }
                retryIndex += 1;
                continue;
              }
            }

            await sealIrrevocableTerminal(ctx, {
              nominalStatus:
                streamResult.streamErrorFrame?.contextOverflow === true
                  ? "limit_exceeded"
                  : "failed",
              finalOutputText: lastAssistantText,
              error: {
                code:
                  streamResult.streamErrorFrame?.contextOverflow === true
                    ? "context_overflow"
                    : startRefusal?.code ?? "model_error",
                message:
                  streamResult.streamErrorFrame?.error.message ??
                  "Model stream ended without terminal frame.",
              },
            });
            return;
          }

          if (streamResult.turnText.length > 0) {
            lastAssistantText = streamResult.turnText;
          }

          const turnComplete =
            streamResult.stopReason === "tool_use" ||
            streamResult.stopReason === "end_turn" ||
            streamResult.stopReason === "stop_sequence";

          let repairedCallsAdded = false;
          if (
            !isConvergenceStep &&
            !hardBudgetExceededAfterSettle &&
            !scheduler.hasActiveSlots &&
            turnComplete &&
            streamResult.turnText.length > 0 &&
            ctx.spec.contextTransform?.afterTextOnlyTurn
          ) {
            const repaired = await ctx.spec.contextTransform.afterTextOnlyTurn({
              step,
              text: streamResult.turnText,
              target: ctx.spec.target,
              allowedToolNames: new Set(catalogByName.keys()),
            });
            if (repaired && repaired.length > 0) {
              repairedCallsAdded = true;
              for (let rIdx = 0; rIdx < repaired.length; rIdx++) {
                const prop = repaired[rIdx]!;
                const repairId = `repaired_${step}_${rIdx}`;
                streamResult.recordRepairedToolSourceIndex(rIdx);
                scheduler.onToolCallStart(rIdx, repairId, prop.name, { repairedFromText: true });
                scheduler.onToolCallDelta(rIdx, repairId, JSON.stringify(prop.args));
                await scheduler.onToolCallEnd(rIdx, repairId);
              }
            }
          }

          const allowMutations = turnComplete && !hardBudgetExceededAfterSettle;
          if (journal.isDurable) {
            const preFinalizeSnap = scheduler.peekClosedTurnCallsSnapshot();
            const canUnlockNow = allowMutations && !isConvergenceStep && !isRunAborted(ctx);
            if (
              repairedCallsAdded ||
              (canUnlockNow &&
                preFinalizeSnap.hasNonPureReadCalls &&
                !inFlightTurnPersistedUnlocked)
            ) {
              const unlockedBlocks = streamResult.assembleBlocks(preFinalizeSnap.toolCalls);
              const unlockedToolSnapshots = collectStepCatalogSnapshots(
                catalogByName,
                metaToolNames,
                metaBatchWrapperNames,
              );
              const unlockedCont =
                hasCachedPreSettleCont &&
                !repairedCallsAdded &&
                !unconfirmedSteerHandoff &&
                ctx.items.length === itemsLenBeforeAttempt
                  ? cachedPreSettleCont
                  : computeTurnContinuationToken(
                      unlockedBlocks,
                      streamResult.attemptUsage,
                      !unconfirmedSteerHandoff,
                      0,
                    );
              await commitJournal(ctx, [
                {
                  kind: "in_flight_turn",
                  state: {
                    step,
                    attemptId,
                    lastAssistantText,
                    turnText: streamResult.turnText,
                    origin: pickModelOrigin(ctx.spec.target),
                    stopReason: streamResult.stopReason,
                    assistantBlocks: unlockedBlocks,
                    ...(streamResult.attemptUsage ? { usage: streamResult.attemptUsage } : {}),
                    ...(unlockedCont ? { continuationToken: unlockedCont } : {}),
                    ...(isConvergenceStep ? { isConvergenceStep: true } : {}),
                    budgetSettled: true,
                    ...(hardBudgetExceededAfterSettle
                      ? { hardBudgetExceededAfterSettle: true }
                      : {}),
                    mutationsUnlocked: canUnlockNow,
                    stepToolSnapshots: unlockedToolSnapshots,
                    ...(Object.keys(preFinalizeSnap.invalidCallErrors).length > 0
                      ? { invalidCallErrors: preFinalizeSnap.invalidCallErrors }
                      : {}),
                  },
                },
              ]);
            }
          }
          const schedOutcome = await scheduler.finalizeStep(
            allowMutations,
            hardBudgetExceededAfterSettle
              ? "budget_exceeded"
              : !turnComplete
                ? "truncated_before_turn_end"
                : undefined,
            isConvergenceStep,
          );
          if (ctx.activeScheduler === scheduler) ctx.activeScheduler = undefined;
          ctx.unconfirmedEffects.push(...schedOutcome.unconfirmedEffects);
          unclosedStepAcceptedJobs =
            schedOutcome.unparkedAcceptedJobs && schedOutcome.unparkedAcceptedJobs.length > 0
              ? {
                  jobs: schedOutcome.unparkedAcceptedJobs,
                  rawSettlements: schedOutcome.settlements,
                }
              : undefined;
          if (schedOutcome.fatalDispatchError instanceof StaleWriterEpochError) {
            throw schedOutcome.fatalDispatchError;
          }

          const baseAssistantTurn: AssistantTurnItem = {
            kind: "assistant_turn",
            seq: ctx.commitChannel.nextSeq(),
            attemptId,
            origin: pickModelOrigin(ctx.spec.target),
            blocks: streamResult.assembleBlocks(schedOutcome.toolCalls),
            stopReason: streamResult.stopReason,
            ...(streamResult.attemptUsage ? { usage: streamResult.attemptUsage } : {}),
          };

          const continuationToken =
            hasCachedPreSettleCont &&
            !repairedCallsAdded &&
            !unconfirmedSteerHandoff &&
            ctx.items.length === itemsLenBeforeAttempt
              ? cachedPreSettleCont
              : computeTurnContinuationToken(
                  baseAssistantTurn.blocks,
                  streamResult.attemptUsage,
                  !unconfirmedSteerHandoff,
                  baseAssistantTurn.seq,
                );

          const assistantTurn: AssistantTurnItem = {
            ...baseAssistantTurn,
            ...(continuationToken ? { continuationToken } : {}),
          };

          if (schedOutcome.fatalDispatchError !== undefined) {
            try {
              await commitTurnAndSettlements(ctx, assistantTurn, schedOutcome.settlements, [], {
                pendingTerminalAfterTurn: {
                  reason: "failed_after_turn",
                  errorMessage:
                    schedOutcome.fatalDispatchError instanceof Error
                      ? schedOutcome.fatalDispatchError.message
                      : String(schedOutcome.fatalDispatchError),
                },
              });
              unclosedStepAcceptedJobs = undefined;
            } catch (commitErr) {
              if (commitErr instanceof StaleWriterEpochError) {
                throw commitErr;
              }
            }
            throw schedOutcome.fatalDispatchError;
          }

          const hasDurableParkedWork =
            journal.isDurable &&
            !schedOutcome.durabilityRequired &&
            !schedOutcome.terminateAfterCallTriggered &&
            !isRunAborted(ctx) &&
            ((schedOutcome.parkedApprovals?.length ?? 0) > 0 ||
              (schedOutcome.parkedExternalJobs?.length ?? 0) > 0);
          if (hasDurableParkedWork) {
            const nextParkedState: DurableParkedRunState = {
              step,
              attemptId,
              lastAssistantText,
              origin: assistantTurn.origin,
              stopReason: assistantTurn.stopReason,
              assistantBlocks: assistantTurn.blocks,
              ...(assistantTurn.usage ? { usage: assistantTurn.usage } : {}),
              ...(assistantTurn.continuationToken
                ? { continuationToken: assistantTurn.continuationToken }
                : {}),
              completedSettlements: schedOutcome.settlements,
              unconfirmedEffects: schedOutcome.unconfirmedEffects,
              pendingApprovals: schedOutcome.parkedApprovals ?? [],
              pendingExternalJobs: schedOutcome.parkedExternalJobs ?? [],
              deferredCalls: schedOutcome.deferredCalls ?? [],
              isConvergenceStep,
              hardBudgetExceededAfterSettle,
              stepToolSnapshots: collectStepCatalogSnapshots(
                catalogByName,
                metaToolNames,
                metaBatchWrapperNames,
              ),
            };
            unclosedStepAcceptedJobs = undefined;
            unmaterializedCheckpoint = {
              catalogByName,
              clearPersistedParkedState: false,
              getState: () => ({
                parkedState: nextParkedState,
                extraEntries: [],
                consumedCommandIds: [],
              }),
            };
            await parkRunAndRelease(nextParkedState);
            unmaterializedCheckpoint = undefined;
            return;
          }

          const liveHardBudgetExceededAfterTools =
            hardBudgetExceededAfterSettle ||
            schedOutcome.hardBudgetExceeded === true ||
            (!ctx.budgetAuthorityMissing && isHardBudgetExceeded(ctx.budgetLease.snapshot()));

          const pendingTermAfterLiveTurn: DurablePendingTerminalAfterTurn | undefined =
            schedOutcome.durabilityRequired
              ? {
                  reason: "durability_required",
                  durabilityRequired: schedOutcome.durabilityRequired,
                }
              : schedOutcome.terminateAfterCallTriggered
                ? {
                    reason: "terminate_after_call",
                    ...(schedOutcome.terminateCallFailed ? { terminateCallFailed: true } : {}),
                  }
                : liveHardBudgetExceededAfterTools
                  ? { reason: "hard_budget_exceeded" }
                  : isConvergenceStep
                    ? { reason: "convergence_step" }
                    : schedOutcome.toolCalls.length === 0
                      ? { reason: "natural_end_turn" }
                      : undefined;

          if (schedOutcome.unparkedAcceptedJobs && schedOutcome.unparkedAcceptedJobs.length > 0) {
            const nestedOkFacts: JournalRecord["entry"][] = [];
            for (const jobEntry of schedOutcome.unparkedAcceptedJobs) {
              if (jobEntry.provisionalNestedSettlement) {
                nestedOkFacts.push({
                  kind: "fact",
                  event: {
                    channel: "fact",
                    runId: ctx.runId,
                    seq: ctx.commitChannel.nextSeq(),
                    version: 0,
                    type: "tool_settled",
                    settlement: jobEntry.provisionalNestedSettlement,
                  },
                });
              }
            }
            unclosedStepAcceptedJobs = {
              assistantTurn,
              rawSettlements: schedOutcome.settlements,
              jobs: schedOutcome.unparkedAcceptedJobs,
            };
            await commitTurnAndSettlements(
              ctx,
              assistantTurn,
              schedOutcome.settlements,
              nestedOkFacts,
              {
                failClosedWithoutQueue: true,
                ...(pendingTermAfterLiveTurn
                  ? { pendingTerminalAfterTurn: pendingTermAfterLiveTurn }
                  : {}),
              },
            );
            unclosedStepAcceptedJobs = undefined;
          } else {
            await commitTurnAndSettlements(
              ctx,
              assistantTurn,
              schedOutcome.settlements,
              [],
              pendingTermAfterLiveTurn
                ? { pendingTerminalAfterTurn: pendingTermAfterLiveTurn }
                : undefined,
            );
            unclosedStepAcceptedJobs = undefined;
          }

          if (schedOutcome.durabilityRequired) {
            await sealIrrevocableTerminal(ctx, {
              nominalStatus: "failed",
              finalOutputText: lastAssistantText,
              durabilityRequired: schedOutcome.durabilityRequired,
              error: {
                code: "durability_required",
                message: new DurabilityRequiredError(
                  schedOutcome.durabilityRequired.reason,
                  schedOutcome.durabilityRequired.callKey,
                ).message,
              },
            });
            return;
          }

          if (schedOutcome.terminateAfterCallTriggered) {
            await sealIrrevocableTerminal(ctx, {
              nominalStatus: schedOutcome.terminateCallFailed ? "failed" : "completed",
              finalOutputText: lastAssistantText,
              ...(schedOutcome.terminateCallFailed
                ? {
                    error: {
                      code: "model_error",
                      message: "Call bound with terminateAfterCall failed.",
                    },
                  }
                : {}),
            });
            return;
          }

          if (isRunAborted(ctx)) {
            await sealForAbortOrDeadline();
            return;
          }

          if (liveHardBudgetExceededAfterTools) {
            await sealIrrevocableTerminal(ctx, {
              nominalStatus: "limit_exceeded",
              finalOutputText: lastAssistantText,
              error: {
                code: "budget_exceeded",
                message: "Authoritative usage exceeded hard budget cap.",
              },
            });
            return;
          }

          if (schedOutcome.toolCalls.length > 0 && !isConvergenceStep) {
            break;
          }

          if (isConvergenceStep) {
            await sealIrrevocableTerminal(ctx, {
              nominalStatus: "limit_exceeded",
              finalOutputText: lastAssistantText,
              error: {
                code: "step_limit_exceeded",
                message: `Reached maxSteps (${limits.maxSteps}) convergence boundary.`,
              },
            });
            return;
          }

          const sealedNatural = await trySealNaturalCompletedUnlessPendingInbox();
          if (!sealedNatural) {
            break;
          }
          return;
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
        if (activeRuns.get(ctx.runId) === ctx) {
          activeRuns.delete(ctx.runId);
          recoveryOrchestrator.releaseRun(ctx.runId);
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
            ctx.resolveTerminal(latestSnap.terminal);
            return;
          }
        } catch {
          // fall through to explicit stale-epoch handoff rejection
        }
        ctx.rejectTerminal(err);
      };
      if (err instanceof StaleWriterEpochError) {
        await handleStaleWriterEpoch();
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (unmaterializedCheckpoint) {
        const snapshot = unmaterializedCheckpoint.getState();
        const {clearPersistedParkedState: clearFlag, catalogByName} = unmaterializedCheckpoint;
        unmaterializedCheckpoint = undefined;
        try {
          await materializeUnparkedStateOnFailure({
            ctx,
            mat: snapshot,
            catalogByName: catalogByName ?? buildStepCatalogAndVisibility(ctx, snapshot.parkedState.step, undefined).catalogByName,
            clearParkedStateEntry: clearFlag,
            errMsg: msg,
            receipts,
            commitTurnAndSettlements,
          });
        } catch (matErr) {
          if (matErr instanceof StaleWriterEpochError) {
            await handleStaleWriterEpoch();
            return;
          }
        }
      }
      if (unclosedStepAcceptedJobs && unclosedStepAcceptedJobs.jobs.length > 0) {
        const pendingStep = unclosedStepAcceptedJobs;
        unclosedStepAcceptedJobs = undefined;
        try {
          await materializeUnclosedStepAcceptedJobsOnFailure({
            ctx,
            pendingStep,
            errMsg: msg,
            isDurableJournal: journal.isDurable,
            commitTurnAndSettlements,
          });
        } catch (wsuErr) {
          if (wsuErr instanceof StaleWriterEpochError) {
            await handleStaleWriterEpoch();
            return;
          }
        }
      }
      const fallbackParams: SealTerminalParams = ctx.closingTerminalParams ?? {
        nominalStatus: "failed",
        finalOutputText: lastAssistantText,
        error: {
          code: err instanceof JournalStartFailure ? "journal_error" : "model_error",
          message: msg,
          ...(err instanceof JournalStartFailure && err.cause instanceof Error && "code" in err.cause
            ? { details: { causeCode: String(err.cause.code) } } : {}),
        },
      };
      try {
        await sealIrrevocableTerminal(ctx, fallbackParams);
      } catch (sealErr) {
        ctx.rejectTerminal(sealErr);
      }
    } finally {
      activeDrivers.delete(ctx);
      if (!parkedAndExited) {
        ctx.driverExited = true;
      }
      ctx.activeScheduler = undefined;
      ctx.rearmDeadlineTimer = undefined;
      notifyCancelPendingWaiters(ctx);
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      stopExternalControlPoller();
    }
  };

  return { executeRunLoop };
}
