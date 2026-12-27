import { isEffectWriter, projectRunControls, recordedParent, isCurrentWriter, childMembership, JournalOperationFailure } from "./journal-state-reducer.js";
import crypto from "node:crypto";
import { subrunCallKey } from "./call-identity.js";
import { delegateIds, foregroundMarker, releaseForeground, type ForegroundOwner } from "./foreground.js";
import { readForegroundAncestors, SharedBudgetLineageCoordinator } from "./budget-lineage.js";
import {
  CrossAuthorityMigrationError,
  DurabilityRequiredError,
  IdempotencyConflictError,
  isSameReasoningOrigin,
  SubRunLimitExceededError,
  StaleWriterEpochError,
  VersionConflictError,
  type BudgetLease,
  type CanonicalItem,
  type DetachSubRunReceipt,
  type DetachSubRunRequest,
  type EngineLimits,
  type EngineRunSpec,
  type FactEvent,
  type ForegroundScope,
  type JournalPort,
  type JournalRunSnapshot,
  type PolicyGate,
  type RunTerminal,
  type SubRunSpec,
} from "./contracts.js";
import { deepCloneAndFreeze } from "./memory-journal.js";
import { journalResources, inheritRunIO, verifiedAuthority, resourceKeysWithin } from "./resource-lock.js";
import {
  type InMemoryBudgetLease,
  DefaultPolicyGate,
  submitting,
  recordedBudgetScopes,
  deriveChildBudget,
  isHardBudgetExceeded,
  unwrapInMemoryBudgetLease,
} from "./retry-and-budget.js";
import { canonicalJsonStringify } from "./schema-validator.js";
import { childApprovalPolicy, IntersectedSubRunPolicyGate } from "./policy.js";
import { intersectTerms } from "./policy-terms.js";
import { ForegroundPolicy, policyDeclaration } from "./run-spec.js";

import { narrowLimits, DEFAULT_MAX_ACTIVE_SUBRUNS, DEFAULT_MAX_SUBRUN_DEPTH } from "./run-limits.js";

export interface ChildObservation {
  readonly result: Promise<RunTerminal | undefined>;
  readonly release: () => void;
}

export interface ManagedSubRunLink {
  readonly parentRunId: string;
  readonly childRunId: string;
  readonly depth: number;
  childLease: BudgetLease;
  readonly ownBudgetSlice?: {
    readonly maxTotalTokens?: number;
    readonly maxCostMicros?: number;
  };
  readonly observation: ChildObservation;
  detached: boolean;
  transferId?: string;
  controllerId?: string;
}

export interface RunTreeParentAccessor {
  readonly runId: string;
  readonly depth: number;
  readonly spec: EngineRunSpec;
  readonly limits?: EngineLimits;
  readonly policyGate: PolicyGate;
  readonly budgetLease: BudgetLease;
  readonly isToolRevoked: (toolName: string) => boolean;
  readonly getCommittedItemsSnapshot: () => readonly CanonicalItem[];
  readonly getVersionAndEpoch: () => Pick<JournalRunSnapshot, "version" | "writerEpoch">;
  readonly nextSeq: () => number;
  readonly syncCommittedVersion: (newVersion: number, fact: FactEvent) => void;
  readonly reconcileExternalSnapshot?: (snap: JournalRunSnapshot) => Promise<void>;
}

export interface RunTreeChildAccessor {
  readonly runId: string;
  readonly getVersionAndEpoch: () => Pick<JournalRunSnapshot, "version" | "writerEpoch">;
  readonly nextSeq: () => number;
  readonly syncCommittedVersion: (newVersion: number, fact: FactEvent, committed?: JournalRunSnapshot) => void;
  readonly reconcileExternalSnapshot?: (snap: JournalRunSnapshot) => Promise<void>;
  readonly applyDetachedBudgetLease: (
    lease: BudgetLease,
    transferId?: string,
  ) => void;
}

/**
 * Coordinates 4-form governed run trees (`spawnSubRun`, foreground cancel cascade,
 * and same-authority multi-run single-transaction `detachSubRun`) (§4.2 4.1, Scenario 5).
 */
interface PendingSpawnEntry {
  readonly childRunId: string;
  committed?: boolean;
  stoppedReason?: string;
  readonly settledPromise: Promise<void>;
  readonly markSettled: () => void;
}

function stoppedParent(state: JournalRunSnapshot, now: number) {
  if (state.cancelAccepted) return "parent_cancelled";
  if (state.closed || (state.runDeadlineAtMs !== undefined && state.runDeadlineAtMs <= now)) return "parent_closed";
}

type CancelChild = (childRunId: string) => Promise<RunTerminal | "detached" | "cancelled">;

export class RunTreeCoordinator {
  /** A parent terminal includes effects of its still-bound foreground subtree.
   * Only committed child openings and the actual dispatch can name a writer. */
  static async locateUnconfirmedWriters(journal: JournalPort, root: JournalRunSnapshot) {
    const writers = new Map<string, { runId: string; intent: Readonly<import("./contracts.js").JournalDispatchState> }>();
    const seen = new Set<string>();
    const unresolved = root.terminal?.unconfirmedEffects ?? [];
    const visit = async (run: JournalRunSnapshot, effects: typeof unresolved | undefined) => {
      if (!run.checkpoint || seen.has(run.runId) || (effects
        ? !run.closed || run.terminal?.runId !== run.runId || (effects.length && run.terminal.status !== "uncertain")
        : run.closed || !run.cancelAccepted)) throw Error("Cannot establish the original writer.");
      seen.add(run.runId);
      // The sealed owner may outlive a cancelled child that never got to seal.
      // Its cancellation fences new work. Only previously issued writes count.
      const pending = effects && new Map(effects.map(effect => [effect.callKey, effect]));
      const local = effects ?? Object.values(run.checkpoint.intentStates).filter(intent =>
        isEffectWriter(intent) && (intent.effectOutcome === "uncertain" || intent.effectOutcome === "pending"));
      for (const effect of local) {
        const intent = run.checkpoint.intentStates[effect.callKey];
        if (!intent) continue;
        if (writers.has(effect.callKey) || !isEffectWriter(intent) || intent.callKey !== effect.callKey ||
            intent.effectIdempotencyKey !== effect.effectIdempotencyKey || intent.toolName !== effect.toolName ||
            !resourceKeysWithin(intent.targetResources, effect.targetResources))
          throw Error("Unconfirmed effect does not match its dispatch.");
        writers.set(effect.callKey, { runId: run.runId, intent });
        pending?.delete(effect.callKey);
      }
      if (pending?.size === 0) return;
      for (const [id, membership] of childMembership(run.facts)) {
        if (membership !== "foreground") continue;
        const origin = run.facts.findLast(f => f.type === "subrun_spawned" && f.childRunId === id);
        const child = await journal.snapshot(id, { checkpoint: true });
        if (origin?.type !== "subrun_spawned" || !origin.childInputId || origin.runId !== run.runId ||
            child?.runId !== id || child.openInputId !== origin.childInputId || child.openingPending ||
            !child.facts.some(f => f.type === "run_opened" && f.runId === id && f.inputId === origin.childInputId) ||
            recordedParent(child) !== run.runId || child.facts.some(f => f.type === "subrun_promoted_to_background")) {
          if (!pending) throw Error("Cannot establish the original foreground opening.");
          continue;
        }
        if (origin.parentCallKey !== undefined) {
          const opening = delegateIds(run.runId, origin.parentCallKey);
          if (!run.checkpoint.intentStates[origin.parentCallKey]?.foreground ||
              opening.runId !== id || opening.inputId !== origin.childInputId)
            throw Error("The foreground delegation does not match its original call.");
        }
        // A child that sealed first passed on its actual effects. A timeout instead
        // covers exactly this opening, including its own late foreground descendants.
        const marker = foregroundMarker(run.runId, id);
        if (!pending) {
          await visit(child, child.terminal?.unconfirmedEffects);
          continue;
        }
        const timeout = pending.get(marker.callKey);
        if (timeout) {
          if (timeout.effectIdempotencyKey !== marker.effectIdempotencyKey || timeout.toolName !== marker.toolName ||
              timeout.targetResources.length !== 1 || timeout.targetResources[0] !== marker.targetResources[0])
            throw Error("Cannot establish the original foreground opening.");
          pending.delete(marker.callKey);
        }
        const owned = child.terminal?.unconfirmedEffects.filter(effect => {
          const parent = pending.get(effect.callKey);
          return parent && parent.effectIdempotencyKey === effect.effectIdempotencyKey && parent.toolName === effect.toolName &&
            resourceKeysWithin(parent.targetResources, effect.targetResources) && resourceKeysWithin(effect.targetResources, parent.targetResources);
        });
        if (timeout || owned?.length) await visit(child, timeout ? child.terminal?.unconfirmedEffects : owned);
        for (const effect of owned ?? []) pending.delete(effect.callKey);
        if (!pending.size) return;
      }
      if (pending?.size) throw Error("No committed foreground dispatch owns this effect.");
    };
    await visit(root, unresolved);
    if (!writers.size) throw Error("No committed dispatch requires a stop proof.");
    return writers;
  }

  private readonly foregroundChildrenByParent = new Map<string, Map<string, ManagedSubRunLink>>();
  private readonly pendingSpawnsByParent = new Map<string, Map<string, PendingSpawnEntry>>();
  private readonly linksByChildId = new Map<string, ManagedSubRunLink>();
  constructor(
    private readonly journal: JournalPort,
    private readonly budgetCoordinator: SharedBudgetLineageCoordinator = new SharedBudgetLineageCoordinator(
      journal,
    ),
  ) {}

  getSubRunLink(childRunId: string): ManagedSubRunLink | undefined {
    return this.linksByChildId.get(childRunId);
  }

  getForegroundChildren(parentRunId: string): readonly ManagedSubRunLink[] {
    const map = this.foregroundChildrenByParent.get(parentRunId);
    if (!map) return [];
    return [...map.values()].filter((link) => !link.detached);
  }

  /**
   * Recursively re-homes the budget leases of all non-detached foreground descendants (`G`, `GG`, ...)
   * onto a parent's newly detached background slice lease (`detached:<parentRunId>`) so post-detach
   * descendant spend is accounted directly against the enclosing detached slice!
   */
  rehomeForegroundDescendantsBudget(input: {
    readonly parentRunId: string;
    readonly parentDetachedLease: BudgetLease;
    readonly transferId?: string;
    readonly wrapLease: (lease: BudgetLease, descendantRunId: string, transferId?: string) => BudgetLease;
    readonly onDescendantRehomed?: (
      descendantRunId: string,
      rehomedLease: BudgetLease,
      transferId?: string,
    ) => void;
  }): void {
    const notify = input.onDescendantRehomed;
    const changed: [string, BudgetLease][] | undefined = notify ? [] : undefined;
    const bind = (parentId: string, parentLease: BudgetLease) => {
      const parent = unwrapInMemoryBudgetLease(parentLease);
      for (const child of this.getForegroundChildren(parentId)) {
        const accepted = unwrapInMemoryBudgetLease(child.childLease)?.getLineageScopes().at(-1);
        const base = parent && accepted ? parent.restoreChildLease(accepted)
          : deriveChildBudget(parentLease, child.childRunId, child.ownBudgetSlice);
        const effective = input.wrapLease(base, child.childRunId, input.transferId);
        child.childLease = effective;
        changed?.push([child.childRunId, effective]);
        bind(child.childRunId, effective);
      }
    };
    bind(input.parentRunId, input.parentDetachedLease);
    // Notifications cannot choose a lease or interrupt a partial subtree move.
    if (notify && changed) for (const [id, lease] of changed) notify(id, lease, input.transferId);
  }

  hasPendingSpawns(parentRunId: string): boolean {
    return (this.pendingSpawnsByParent.get(parentRunId)?.size ?? 0) > 0;
  }

  hasUnstoppedPendingSpawns(parentRunId: string): boolean {
    const map = this.pendingSpawnsByParent.get(parentRunId);
    if (!map) return false;
    for (const entry of map.values()) {
      if (entry.stoppedReason === undefined) return true;
    }
    return false;
  }

  isPendingSpawnStopped(parentRunId: string, childRunId: string): string | undefined {
    return this.pendingSpawnsByParent.get(parentRunId)?.get(childRunId)?.stoppedReason;
  }

  /**
   * Marks all in-flight `spawnSubRun` calls for `parentRunId` as stopped and waits up to `graceMs`
   * for them to settle before parent seals terminal; returns any childRunIds still unsettled after grace.
   */
  async stopAndDrainPendingSpawns(
    parentRunId: string,
    reason: string,
    graceMs = 250,
  ): Promise<readonly string[]> {
    const map = this.pendingSpawnsByParent.get(parentRunId);
    if (!map || map.size === 0) return [];
    const entries = [...map.values()];
    for (const entry of entries) {
      if (!entry.stoppedReason) {
        entry.stoppedReason = reason;
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all(entries.map((e) => e.settledPromise)),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(20, graceMs));
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    const stillPending: string[] = [];
    const current = this.pendingSpawnsByParent.get(parentRunId);
    for (const entry of entries) {
      if (current?.get(entry.childRunId) === entry && !entry.committed) {
        stillPending.push(entry.childRunId);
      }
    }
    return stillPending;
  }

  /** Bind a child's persisted open identity to its parent before any child driver starts. */
  async commitForegroundCreation(
    parent: RunTreeParentAccessor & ForegroundOwner,
    child: {
      runId: string;
      inputId: string;
      payloadDigest: string;
      writerEpoch: number;
      initialEntries?: readonly import("./contracts.js").RunOpeningEntry[];
      persistedSpec?: import("./contracts.js").PersistedRunSpecHeader;
    },
    relation: { depth: number; contextMode: "isolated" | "fork_prefix"; parentCallKey?: string },
    stopped: () => boolean,
    verifyExisting: () => Promise<unknown>,
  ): Promise<{ created: boolean; observe: boolean }> {
    if (!this.journal.commitMultiRun)
      throw new Error("Sub-run creation requires an atomic multi-run journal.");
    const { parentCallKey } = relation;
    const committed = (created: boolean, snapshot?: JournalRunSnapshot, detached = false) => {
      const result = detached ? "detached" : snapshot && this.foregroundResult(parent.runId, child.runId, snapshot);
      // A late acknowledgement can settle a spawn that already exceeded the parent's grace.
      parent.knownForegroundChildIds.add(child.runId);
      if (result) this.settleForeground(parent, child.runId, result);
      return { created, observe: !result && !snapshot?.closed };
    };
    const checkBinding = (snapshot: JournalRunSnapshot) => {
      let bound = false;
      for (const f of snapshot.facts) {
        if (f.type !== "subrun_spawned") continue;
        if (f.childRunId !== child.runId && (parentCallKey === undefined || f.parentCallKey !== parentCallKey)) continue;
        if (f.parentCallKey !== parentCallKey || (parentCallKey !== undefined &&
            (bound || f.childRunId !== child.runId || f.childInputId !== child.inputId))) {
          throw new IdempotencyConflictError(parentCallKey ?? child.inputId, "The child and its originating call must match the original binding.");
        }
        if (f.childInputId !== child.inputId) continue;
        if (f.contextMode !== relation.contextMode)
          throw new IdempotencyConflictError(child.inputId, "The original child has a different context mode.");
        bound = true;
      }
      return bound;
    };
    for (let pass = 0; ; pass++) {
      const snapshot = await this.journal.snapshot(parent.runId);
      if (
        !snapshot ||
        stoppedParent(snapshot, Date.now()) ||
        snapshot.writerEpoch !== parent.getVersionAndEpoch().writerEpoch ||
        stopped()
      ) {
        throw new Error("The parent can no longer create a foreground child.");
      }
      await parent.reconcileExternalSnapshot?.(snapshot);
      const bound = checkBinding(snapshot);
      const existing = await this.journal.snapshot(child.runId);
      const membership = childMembership(snapshot.facts).get(child.runId);
      if (parentCallKey !== undefined && (bound !== !!existing || (bound && membership !== "foreground" && membership !== "detached"))) {
        throw new IdempotencyConflictError(parentCallKey, "Cannot adopt an unbound or unrelated child for a delegated call.");
      }
      if (existing) {
        if (
          (existing.parentRunId ?? existing.persistedSpec?.parentRunId) !== parent.runId ||
          existing.openInputId !== child.inputId
        ) {
          throw new IdempotencyConflictError(
            child.runId,
            "The existing child belongs to a different spawn request.",
          );
        }
        await verifyExisting();
        if (membership === "foreground" || membership === "detached")
          return committed(false, existing, membership === "detached");
      } else if (
        membership === "foreground" &&
        snapshot.facts.some(
          (f) =>
            f.type === "subrun_spawned" &&
            f.childRunId === child.runId &&
            f.childInputId !== undefined,
        )
      ) {
        throw new Error("The journal is missing a previously committed named child.");
      }
      const ancestors = recordedParent(snapshot) === undefined ? [] :
        await readForegroundAncestors(snapshot, id => this.budgetCoordinator.readLineageSnapshot(id, true));
      const now = Date.now();
      if (stopped() || stoppedParent(snapshot, now) || ancestors.some(owner => stoppedParent(owner, now)))
        throw new Error("The parent can no longer create a foreground child.");
      if (parentCallKey !== undefined) {
        const dispatch = snapshot.facts.findLast(f => f.type === "tool_dispatched" && f.callKey === parentCallKey);
        const scope = child.persistedSpec?.foregroundScope;
        if (dispatch?.type !== "tool_dispatched" || !dispatch.foreground || dispatch.writerEpoch !== snapshot.writerEpoch ||
            !scope || (dispatch.effectClass === "pure_read" && !scope.readOnly) ||
            !resourceKeysWithin(dispatch.targetResources, scope.resources) ||
            snapshot.facts.some(f => f.type === "tool_settled" && f.settlement.callKey === parentCallKey) ||
            parent.isToolRevoked(dispatch.toolName) || isHardBudgetExceeded(parent.budgetLease.snapshot())) {
          throw new Error("The originating tool call can no longer delegate.");
        }
      }
      // Withdrawals after this commit address the child directly. The earlier
      // ones must travel with its opening, even if the parent is later detached.
      const family = [projectRunControls(snapshot), ...ancestors];
      const inheritedRevocations = family.some(run => run.allToolsRevoked)
        ? "all" as const : [...new Set(family.flatMap(run => run.revokedTools))];
      const opening = child.initialEntries ?? [];
      const entries = inheritedRevocations.length ? opening.map(entry => entry.kind === "fact"
        ? { ...entry, event: { ...entry.event, inheritedRevocations } } : entry) : opening;
      const fact: FactEvent = {
        channel: "fact",
        runId: parent.runId,
        seq: parent.nextSeq(),
        version: snapshot.version + 1,
        type: "subrun_spawned",
        childRunId: child.runId,
        childInputId: child.inputId,
        ...relation,
      };
      try {
        await this.journal.commitMultiRun([
          {
            runId: parent.runId,
            expectedVersion: snapshot.version,
            writerEpoch: snapshot.writerEpoch,
            entries: [{ kind: "fact", event: fact }],
          },
          existing
            ? {
                runId: child.runId,
                expectedVersion: existing.version,
                writerEpoch: existing.writerEpoch,
                entries: [],
              }
            : {
                runId: child.runId,
                expectedVersion: -1,
                writerEpoch: child.writerEpoch,
                entries,
                create: {
                  inputId: child.inputId,
                  payloadDigest: child.payloadDigest,
                  persistedSpec: child.persistedSpec,
                },
              },
          ...ancestors.map(({ runId, version, writerEpoch }) => ({
            runId, expectedVersion: version, writerEpoch, entries: [],
          })),
        ]);
        parent.syncCommittedVersion(fact.version, fact);
        return committed(!existing, existing);
      } catch (error) {
        if (error instanceof VersionConflictError && pass < 7 && error.expectedVersion !== -1)
          continue;
        // Resolve lost acknowledgements against both committed identities.
        const [p, c] = await Promise.all([this.journal.snapshot(parent.runId), this.journal.snapshot(child.runId)])
          .catch(cause => { throw new JournalOperationFailure(cause); });
        if (
          !p ||
          !c ||
          (c.parentRunId ?? c.persistedSpec?.parentRunId) !== parent.runId ||
          c.openInputId !== child.inputId ||
          !checkBinding(p)
        ) {
          if (
            !c &&
            error instanceof VersionConflictError &&
            error.expectedVersion === -1 &&
            error.actualVersion === -1
          ) {
            throw new Error(
              "The journal cannot conditionally create a named child in a multi-run transaction.",
              { cause: error },
            );
          }
          throw error;
        }
        await verifyExisting();
        await parent.reconcileExternalSnapshot?.(p);
        const relation = childMembership(p.facts).get(child.runId);
        if (relation !== "foreground" && relation !== "detached") throw error;
        const created = !(error instanceof VersionConflictError) && c.version === (child.initialEntries?.length ?? 0) &&
          !c.closed && c.writerEpoch === child.writerEpoch;
        return committed(created, c, relation === "detached");
      }
    }
  }

  pendingSpawn(parentRunId: string, childRunId: string): Promise<void> | undefined {
    return this.pendingSpawnsByParent.get(parentRunId)?.get(childRunId)?.settledPromise;
  }

  async reserveSpawnSlot(
    parent: RunTreeParentAccessor & ForegroundOwner,
    childRunId: string,
  ): Promise<{
    readonly nextDepth: number;
    readonly isParentStopping: () => string | undefined;
    readonly releaseReservation: () => void;
    readonly markCommitted: () => void;
  }> {
    const maxDepth = parent.limits?.maxSubRunDepth ?? DEFAULT_MAX_SUBRUN_DEPTH;
    const nextDepth = parent.depth + 1;
    if (nextDepth > maxDepth) {
      throw new SubRunLimitExceededError("max_depth", maxDepth, nextDepth);
    }

    const maxActive = parent.limits?.maxActiveSubRuns ?? DEFAULT_MAX_ACTIVE_SUBRUNS;
    const pending = this.pendingSpawnsByParent.get(parent.runId) ?? new Map<string, PendingSpawnEntry>();
    const known = parent.knownForegroundChildIds;
    const count = () => {
      let n = known.size;
      for (const [id, entry] of pending) if (!entry.committed && !known.has(id)) n++;
      return n;
    };
    if (!known.has(childRunId) && count() >= maxActive) {
      const missing = known.size ? await this.recheckForegroundChildren(parent) : undefined;
      const active = count();
      if (active >= maxActive) {
        const limit = new SubRunLimitExceededError("max_active_subruns", maxActive, active + 1);
        if (missing) throw new Error(`Cannot verify the earlier spawn of "${missing}" while reserving the last child slot.`, { cause: limit });
        throw limit;
      }
    }
    let markSettled!: () => void;
    const settledPromise = new Promise<void>((resolve) => {
      markSettled = resolve;
    });
    const entry: PendingSpawnEntry = {
      childRunId,
      settledPromise,
      markSettled,
    };
    this.pendingSpawnsByParent.set(parent.runId, pending);
    pending.set(childRunId, entry);
    let released = false;
    return {
      nextDepth,
      isParentStopping: () => entry.stoppedReason,
      markCommitted: () => { entry.committed = true; },
      releaseReservation: () => {
        if (released) return;
        released = true;
        const pMap = this.pendingSpawnsByParent.get(parent.runId);
        if (pMap?.get(childRunId) === entry) {
          pMap.delete(childRunId);
          if (pMap.size === 0) {
            this.pendingSpawnsByParent.delete(parent.runId);
          }
        }
        entry.markSettled();
      },
    };
  }

  buildChildRunSpec(input: {
    readonly parent: RunTreeParentAccessor;
    readonly subSpec: SubRunSpec;
    readonly nextDepth: number;
    readonly originalPrefix?: readonly CanonicalItem[];
    readonly delegateScope?: ForegroundScope;
  }): {
    readonly childRunSpec: EngineRunSpec;
    readonly childLease: BudgetLease;
    readonly contextMode: "isolated" | "fork_prefix";
  } {
    const { parent, subSpec, nextDepth } = input;
    const inherited = parent.spec.foregroundScope;
    const scope = input.delegateScope ?? inherited;
    if (inherited && scope && ((inherited.readOnly && !scope.readOnly) ||
        !resourceKeysWithin(inherited.resources, scope.resources))) {
      throw new Error("A delegated child cannot widen its parent's resource or effect scope.");
    }
    const contextMode: "isolated" | "fork_prefix" =
      subSpec.contextMode === "fork_prefix" && subSpec.allowForkPrefix === true
        ? "fork_prefix"
        : "isolated";

    if (subSpec.contextMode === "fork_prefix" && subSpec.allowForkPrefix !== true) {
      throw new Error(
        `Sub-run "${subSpec.runId}" requested contextMode="fork_prefix" without explicit allowForkPrefix=true authorization.`,
      );
    }

    // Intersect tool list (child can only select a subset of tools it provides/inherits).
    const parentTools = parent.spec.tools ?? [];
    const candidateTools = inherited && subSpec.tools ? subSpec.tools.map(tool => {
      const accepted = parentTools.find(t => t.name === tool.name);
      if (!accepted || accepted.version !== tool.version || accepted.execute !== tool.execute)
        throw new Error("A foreground descendant cannot replace its inherited tool implementation.");
      return accepted;
    }) : subSpec.tools ?? parentTools;
    const allowedSet = subSpec.allowedTools ? new Set(subSpec.allowedTools) : undefined;
    const filteredTools = allowedSet
      ? candidateTools.filter((t) => allowedSet.has(t.name))
      : candidateTools;

    // Only the static ceiling and this layer's authority belong to the child.
    const parentGate = parent.policyGate;
    const inheritedPolicy = policyDeclaration(parentGate instanceof ForegroundPolicy
      ? parentGate.capture().gate : parentGate);
    const names = filteredTools.map(t => t.name).filter(name => !inheritedPolicy.deniedTools?.includes(name) &&
      (!inheritedPolicy.allowedTools || inheritedPolicy.allowedTools.includes(name)));
    const local = subSpec.policyGate
      ? new IntersectedSubRunPolicyGate({ parentPolicyGate: subSpec.policyGate, childAllowedTools: names })
      : new DefaultPolicyGate({ allowedTools: names });

    const childLease = deriveChildBudget(parent.budgetLease, subSpec.runId, subSpec.budgetSlice);

    const initialHistoryItems =
      contextMode === "fork_prefix"
        ? input.originalPrefix ?? deepCloneAndFreeze(parent.getCommittedItemsSnapshot())
        : undefined;

    const target = subSpec.target ?? parent.spec.target;
    const inheritedRates = isSameReasoningOrigin(target, parent.spec.target);
    const pricing = subSpec.pricing ?? (inheritedRates ? parent.spec.pricing : undefined);
    const childRunSpec: EngineRunSpec = {
      target,
      ...(scope ? { foregroundScope: scope } : {}),
      ...(subSpec.systemPrompt !== undefined
        ? { systemPrompt: subSpec.systemPrompt }
        : parent.spec.systemPrompt !== undefined
          ? { systemPrompt: parent.spec.systemPrompt }
          : {}),
      input: subSpec.input,
      tools: filteredTools,
      ...(parent.spec.maxOutputTokens !== undefined
        ? { maxOutputTokens: parent.spec.maxOutputTokens }
        : {}),
      ...(pricing ? { pricing } : {}),
      pricingKnown: subSpec.pricing !== undefined || (inheritedRates && (parent.spec.pricingKnown ?? pricing !== undefined)),
      ...(parent.spec.lossyModalityPolicy
        ? { lossyModalityPolicy: parent.spec.lossyModalityPolicy }
        : {}),
      limits: narrowLimits(parent.limits ?? parent.spec.limits, subSpec.limits),
      governance: {
        policyGate: local,
        budgetLease: childLease,
      },
      unattendedPolicy: childApprovalPolicy(parent.spec.unattendedPolicy, subSpec.unattendedPolicy),
      ...(subSpec.metadata ? { metadata: subSpec.metadata } : {}),
      parentRunId: parent.runId,
      subRunDepth: nextDepth,
      ...(initialHistoryItems ? { initialHistoryItems } : {}),
    };

    return { childRunSpec, childLease, contextMode };
  }

  /** A bare terminal cannot attribute effects: a different writer may already have promoted the child. */
  private foregroundResult(parentId: string, childId: string, child: JournalRunSnapshot): RunTerminal | "detached" | undefined {
    if (child.runId !== childId || recordedParent(child) !== parentId)
      throw new Error("Cannot establish foreground ownership.");
    const promotion = child.facts.find(f => f.type === "subrun_promoted_to_background");
    if (promotion) {
      if (promotion.parentRunId !== parentId) throw new Error("Mismatched foreground transfer.");
      this.syncExternalDetachFact(promotion);
      return "detached";
    }
    return child.closed && child.terminal?.runId === childId ? child.terminal : undefined;
  }

  private settleForeground(parent: ForegroundOwner, id: string, result: RunTerminal | "detached"): void {
    if (result !== "detached") inheritRunIO(this.journal, parent.runId, id);
    releaseForeground(parent, id);
    if (result !== "detached" && result.unconfirmedEffects.length) {
      const seen = new Set(parent.unconfirmedEffects.map(effect => effect.callKey));
      for (const effect of result.unconfirmedEffects) {
        if (!seen.has(effect.callKey)) parent.unconfirmedEffects.push(effect);
        seen.add(effect.callKey);
      }
    }
    const link = this.foregroundChildrenByParent.get(parent.runId)?.get(id);
    if (link && result !== "detached") {
      this.dropLink(link);
      link.observation.release();
    }
  }

  /** Recheck occupied slots without waiting for the next observer tick. */
  private async recheckForegroundChildren(parent: ForegroundOwner): Promise<string | undefined> {
    let unverified: string | undefined;
    await Promise.all(Array.from(parent.knownForegroundChildIds, async id => {
      const child = await this.journal.snapshot(id).catch(() => undefined);
      if (!parent.knownForegroundChildIds.has(id)) return;
      const result = child && this.foregroundResult(parent.runId, id, child);
      if (result) this.settleForeground(parent, id, result);
      else if (!child || child.closed) unverified ??= id;
    }));
    return unverified;
  }

  private dropLink(link: ManagedSubRunLink): void {
    this.linksByChildId.delete(link.childRunId);
    this.removeForeground(link.parentRunId, link.childRunId);
  }

  registerForegroundChild(link: ManagedSubRunLink, parent: ForegroundOwner): void {
    let set = this.foregroundChildrenByParent.get(link.parentRunId);
    if (!set) {
      set = new Map();
      this.foregroundChildrenByParent.set(link.parentRunId, set);
    }
    set.set(link.childRunId, link);
    this.linksByChildId.set(link.childRunId, link);

    void link.observation.result.then(terminal => {
      if (this.linksByChildId.get(link.childRunId) !== link) return;
      if (!link.detached && terminal?.runId === link.childRunId && !terminal.unconfirmedEffects.length)
        return this.settleForeground(parent, link.childRunId, terminal);
      this.dropLink(link);
      if (link.detached) releaseForeground(parent, link.childRunId);
    });
  }

  private detachLink(link: ManagedSubRunLink, transferId: string, controllerId?: string): void {
    link.detached = true;
    link.transferId = transferId;
    if (controllerId !== undefined) link.controllerId = controllerId;
    this.removeForeground(link.parentRunId, link.childRunId);
    // The parent receipt alone does not carry the child's new permission ceiling.
    if (controllerId !== undefined) link.observation.release();
  }

  private removeForeground(parent: string, child: string): void {
    const children = this.foregroundChildrenByParent.get(parent);
    if (!children) return;
    children.delete(child);
    if (!children.size) this.foregroundChildrenByParent.delete(parent);
  }

  /**
   * Synchronizes in-memory foreground link / policy gate state when another engine instance on
   * the SAME authority committed `subrun_detached_from_parent` or `subrun_promoted_to_background`.
   */
  syncExternalDetachFact(fact: FactEvent): ManagedSubRunLink | undefined {
    if (fact.type === "subrun_detached_from_parent") {
      const link = this.linksByChildId.get(fact.childRunId);
      if (link) {
        this.detachLink(link, fact.transferId);
      }
      return link;
    }
    if (fact.type === "subrun_promoted_to_background") {
      const link = this.linksByChildId.get(fact.runId);
      if (link) {
        this.detachLink(link, fact.transferId, fact.controllerId);
      }
      return link;
    }
    return undefined;
  }

  /** The same two versions arbitrate cancellation and promotion, even for a stale hot link. */
  async cancelForegroundChild(
    parentRunId: string, childRunId: string, reason: string, parentEpoch: number,
  ): Promise<RunTerminal | "detached" | "cancelled"> {
    if (!this.journal.commitMultiRun) throw new Error("Cannot verify foreground ownership atomically.");
    // The committed fact identifies the parent. A public id can never stand in for it.
    const commandId = crypto.randomUUID();
    const digest = crypto.createHash("sha256").update(canonicalJsonStringify({ type: "cancel", reason })).digest("hex");
    for (let retry = 0; ; retry++) {
      const [parent, child] = await Promise.all([this.journal.snapshot(parentRunId), this.journal.snapshot(childRunId)]);
      if (!parent || !child) throw new Error("Missing foreground ownership records.");
      const membership = childMembership(parent.facts).get(childRunId);
      const result = this.foregroundResult(parentRunId, childRunId, child);
      if (membership === "detached") return "detached";
      if (membership !== "foreground") throw new Error("Cannot establish foreground ownership.");
      if (result) return result;
      if (child.closed) throw new Error("The closed child is missing its terminal.");
      if (child.cancelAccepted) return "cancelled";
      if (parent.writerEpoch !== parentEpoch && !parent.cancelAccepted)
        throw new StaleWriterEpochError(parentRunId, parentEpoch, parent.writerEpoch);
      const seq = computeSnapshotMaxSeq(child) + 1;
      try {
        await this.journal.commitMultiRun([
          { runId: parentRunId, expectedVersion: parent.version, writerEpoch: parent.writerEpoch, entries: [] },
          { runId: childRunId, expectedVersion: child.version, writerEpoch: child.writerEpoch, entries: [
            { kind: "fact", event: { channel: "fact", type: "cancel_accepted", runId: childRunId,
              commandId, cascadeParentRunId: parentRunId, reason, seq, version: child.version + 1 } },
            { kind: "command_receipt", commandId, digest,
              receipt: { runId: childRunId, commandId, status: "consumed", acceptedSeq: seq } },
          ] },
        ]);
        return "cancelled";
      } catch (error) {
        // A lost acknowledgement also advances the child version. Re-read both sides.
        if (retry >= 7 || error instanceof IdempotencyConflictError) throw error;
      }
    }
  }

  async cascadeCancelForegroundChildren(input: {
    readonly parentRunId: string;
    readonly cancelChild: CancelChild;
    readonly extraForegroundChildIds?: readonly string[];
    readonly observeChild?: (childRunId: string) => ChildObservation;
    readonly graceMs?: number;
  }): Promise<
    readonly {
      readonly childRunId: string;
      readonly terminal?: RunTerminal;
      readonly notForeground?: true;
    }[]
  > {
    const hotChildren = this.getForegroundChildren(input.parentRunId);
    const byId = new Map<string, ManagedSubRunLink | undefined>();
    for (const link of hotChildren) {
      byId.set(link.childRunId, link);
    }
    for (const extraId of input.extraForegroundChildIds ?? []) {
      const existingLink = this.linksByChildId.get(extraId);
      if (!byId.has(extraId)) {
        byId.set(extraId, existingLink);
      }
    }
    if (byId.size === 0) return [];
    const graceMs = Math.max(50, input.graceMs ?? (this.journal.isDurable ? 1_500 : 500));

    const results = await Promise.all(
      [...byId.entries()].map(async ([childRunId, link]) => {
        let observation = link?.observation;
        let expired = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const stop = async (): Promise<{
          childRunId: string;
          terminal?: RunTerminal;
          notForeground?: true;
        }> => {
          if (link?.detached) return { childRunId, notForeground: true };
          const result = await input.cancelChild(childRunId);
          if (result === "detached") return { childRunId, notForeground: true };
          if (result !== "cancelled") return { childRunId, terminal: result };
          if (expired) return { childRunId };
          observation ??= input.observeChild?.(childRunId);
          const term = observation ? await observation.result : (await this.journal.snapshot(childRunId))?.terminal;
          return { childRunId, ...(term ? { terminal: term } : {}) };
        };
        try {
          const settled = await Promise.race([
            stop().catch(() => ({ childRunId, terminal: undefined, notForeground: undefined })),
            new Promise<{ childRunId: string; terminal?: RunTerminal; notForeground?: true }>(
              (resolve) => {
                timer = setTimeout(() => {
                  expired = true;
                  resolve({ childRunId });
                }, graceMs);
              },
            ),
          ]);
          return link?.detached ? { childRunId, notForeground: true as const } : settled;
        } finally {
          if (timer !== undefined) clearTimeout(timer);
          if (!link?.detached) observation?.release();
        }
      }),
    );
    return results;
  }

  needsForegroundTeardown(parent: ForegroundOwner): boolean {
    if (this.hasUnstoppedPendingSpawns(parent.runId)) return true;
    for (const id of parent.knownForegroundChildIds) {
      const key = subrunCallKey(id);
      if (!parent.unconfirmedEffects.some(effect => effect.callKey === key)) return true;
    }
    return false;
  }

  async teardownBeforeParentTerminal(input: {
    readonly parent: ForegroundOwner;
    readonly reason: string;
    readonly cancelChild: CancelChild;
    readonly observeChild: (childRunId: string) => ChildObservation;
  }): Promise<void> {
    const { parent } = input;
    const hung = await this.stopAndDrainPendingSpawns(parent.runId, input.reason);
    const unresolved = (id: string, reason: string) => {
      const marker = foregroundMarker(parent.runId, id);
      if (parent.unconfirmedEffects.some(effect => effect.callKey === marker.callKey)) return;
      parent.unconfirmedEffects.push({ ...marker, reason });
    };
    for (const id of hung) {
      if (!parent.knownForegroundChildIds.has(id))
        unresolved(id, `In-flight foreground sub-run spawn "${id}" did not settle within bounded teardown grace.`);
    }
    const results = await this.cascadeCancelForegroundChildren({
      parentRunId: parent.runId,
      extraForegroundChildIds: [...parent.knownForegroundChildIds],
      cancelChild: async id => {
        // Use the committed membership for a sealed child. An active child still needs
        // the two-sided conditional cancellation, including the race with detach.
        const child = await this.journal.snapshot(id);
        if (!child) throw new Error("Missing foreground child.");
        return this.foregroundResult(parent.runId, id, child) ?? input.cancelChild(id);
      },
      observeChild: input.observeChild,
    });
    for (const { childRunId: id, terminal, notForeground } of results) {
      if (!parent.knownForegroundChildIds.has(id)) continue;
      if (notForeground) this.settleForeground(parent, id, "detached");
      else if (terminal?.runId === id) this.settleForeground(parent, id, terminal);
      else unresolved(id, `Foreground sub-run "${id}" did not finish within bounded cancel grace.`);
    }
  }

  /**
   * Same-authority single-transaction atomic `detachSubRun` (§4.2 4.1, Scenario 5):
   *   - Deterministically rejects cross-authority mid-run hot migration (`CrossAuthorityMigrationError`);
   *   - Converges idempotently on `transferId` even after process restart / lost confirmation;
   *   - Atomically validates `(parent: active & !cancelAccepted)` AND `(child: active & !closed)` in ONE
   *     `journal.commitMultiRun([parentOp, childOp])` transaction (zero prepare tables, zero tombstones).
   */
  async detachSubRun(input: {
    readonly req: DetachSubRunRequest;
    readonly withOrderedRunLocks: <T>(runIds: readonly string[], fn: () => Promise<T>) => Promise<T>;
    readonly getParent: () => RunTreeParentAccessor | undefined;
    readonly getChild: () => RunTreeChildAccessor | undefined;
    readonly parkedParentBudgetLease?: BudgetLease;
    readonly getBudgetLeaseAt?: (runId: string, writerEpoch: number) => BudgetLease | undefined;
    readonly unverifiedDefaultBudgetLease?: BudgetLease;
    readonly onParkedChildDetached?: (
      lease: BudgetLease,
      fact: FactEvent,
      childSnap?: JournalRunSnapshot,
    ) => void;
  }): Promise<DetachSubRunReceipt> {
    const { req } = input;

    // 1. Non-durable MemoryJournal CANNOT promise durable background handoff (§4.2 1.2)!
    if (!this.journal.isDurable || typeof this.journal.commitMultiRun !== "function") {
      throw new DurabilityRequiredError("background_handoff", req.childRunId);
    }

    return input.withOrderedRunLocks([req.parentRunId, req.childRunId], async () => {
      const requestDigest = computeDetachRequestDigest(req);
      const rejected = (reason: NonNullable<DetachSubRunReceipt["reason"]>): DetachSubRunReceipt => ({
        transferId: req.transferId, parentRunId: req.parentRunId, childRunId: req.childRunId, detached: false, reason,
      });

      // Resolve a retry from the bilateral committed facts and transfer index.
      const currentRuntime = <T extends RunTreeParentAccessor | RunTreeChildAccessor>(local: T | undefined, snap: JournalRunSnapshot | undefined) =>
        local && isCurrentWriter(snap, local.getVersionAndEpoch().writerEpoch) ? local : undefined;
      const budgetAt = (id: string, epoch: number | undefined, fallback?: BudgetLease) =>
        input.getBudgetLeaseAt ? (epoch === undefined ? undefined : input.getBudgetLeaseAt(id, epoch)) : fallback;
      const maxCasAttempts = 24;
      for (let casAttempt = 0; casAttempt < maxCasAttempts; casAttempt++) {
        try {
          const {
            parentSnap,
            childSnap,
            committed: alreadyCommittedOnJournal,
          } = await this.readConsistentTransferPairSnapshots(req, requestDigest);
          const sourceId = verifiedAuthority(parentSnap?.authorityId, childSnap?.authorityId);
          const authority = journalResources(this.journal, sourceId).authorityId;
          let sameTarget = req.targetAuthorityId === undefined || req.targetAuthorityId === authority;
          const target = req.targetJournal;
          if (sameTarget && target !== undefined && target !== this.journal) {
            // A fresh forwarding port has no local history. Read the actual child
            // without opening, claiming or changing anything on the target.
            sameTarget = false;
            if (authority !== undefined && target.isDurable &&
                (target.authorityId === undefined || target.authorityId === authority)) {
              const proof = await target.snapshot(req.childRunId);
              if (proof && proof.runId === req.childRunId && proof.openInputId === childSnap?.openInputId &&
                  (proof.authorityId ?? target.authorityId) === authority)
                sameTarget = journalResources(target, proof.authorityId).authorityId === authority;
            }
          }
          if (alreadyCommittedOnJournal) {
            if (!sameTarget) {
              throw new IdempotencyConflictError(
                req.transferId,
                `Transfer "${req.transferId}" was already committed with different authority parameters.`,
              );
            }
            const parent = currentRuntime(input.getParent(), parentSnap);
            const child = currentRuntime(input.getChild(), childSnap);
            const link = this.linksByChildId.get(req.childRunId);
            const parentEv = (parentSnap?.facts ?? []).find(
              (f): f is Extract<FactEvent, { type: "subrun_detached_from_parent" }> =>
                f.type === "subrun_detached_from_parent" && f.transferId === req.transferId,
            );
            const childEv = (childSnap?.facts ?? []).find(
              (f): f is Extract<FactEvent, { type: "subrun_promoted_to_background" }> =>
                f.type === "subrun_promoted_to_background" && f.transferId === req.transferId,
            );
            if (parent && parentSnap) {
              if (parent.reconcileExternalSnapshot) {
                await parent.reconcileExternalSnapshot(parentSnap);
              } else if (parentEv) {
                parent.syncCommittedVersion(parentSnap.version, parentEv);
              }
            }
            if (child && childSnap) {
              if (child.reconcileExternalSnapshot) {
                await child.reconcileExternalSnapshot(childSnap);
              } else if (childEv) {
                child.syncCommittedVersion(childSnap.version, childEv);
              }
            }
            const committedTokens = alreadyCommittedOnJournal.transferredTokens;
            const committedCost = alreadyCommittedOnJournal.transferredCostMicros;
            const committedControllerId = childEv?.controllerId ?? req.controllerId;

            const retryOwnership = resolveDetachParentBudgetOwnership(
              parent,
              budgetAt(req.parentRunId, parentSnap?.writerEpoch, input.parkedParentBudgetLease),
              input.unverifiedDefaultBudgetLease,
              parentSnap,
            );
            const candidate = unwrapInMemoryBudgetLease(retryOwnership.directParentLease) ?? retryOwnership.sharedRootDefaultLease;
            const promotion = parentSnap?.facts.findLast(f => f.type === "subrun_promoted_to_background");
            // Replaying the child's receipt cannot move an earlier debit to its parent's new slice.
            const origin = parentEv?.debitScopeIds
              ? candidate?.findMatchingAncestorForScopes(parentEv.debitScopeIds, false)?.node
              : promotion && parentEv && promotion.version > parentEv.version ? undefined : candidate;
            const applied = !parentSnap?.persistedSpec?.budgetSpec?.externalAuthorityRequired
              ? origin?.ensureCommittedExternalTransfer({
                transferId: req.transferId, childRunId: req.childRunId,
                committedTokens, committedCostMicros: committedCost,
              }) : undefined;
            const lease = childSnap && childEv
              ? this.budgetCoordinator.restorePromotedLease(childSnap, childEv, child?.getVersionAndEpoch().writerEpoch, applied) : applied;
            if (lease && child) child.applyDetachedBudgetLease(lease, req.transferId);
            else if (lease && childEv) input.onParkedChildDetached?.(lease, childEv, childSnap);
            if (link && !link.detached) {
              this.detachLink(link, req.transferId, committedControllerId);
            }
            return alreadyCommittedOnJournal;
          }

          await this.budgetCoordinator.assertTransferNotConflictingOnOtherPair({
            transferId: req.transferId,
            parentRunId: req.parentRunId,
            childRunId: req.childRunId,
            controllerId: req.controllerId,
            requestDigest,
          });

          // 3. Reject cross-authority mid-run hot migration OR independent external-ledger balance transfer
          //    without a shared single-transaction commit point BEFORE any external call or state mutation (§4.2 4.1).
          if (!sameTarget) {
            throw new CrossAuthorityMigrationError(req.parentRunId, req.childRunId);
          }

          const parent = currentRuntime(input.getParent(), parentSnap);
          const child = currentRuntime(input.getChild(), childSnap);
          const link = this.linksByChildId.get(req.childRunId);
          const parentOwnership = resolveDetachParentBudgetOwnership(
            parent,
            budgetAt(req.parentRunId, parentSnap?.writerEpoch, input.parkedParentBudgetLease),
            input.unverifiedDefaultBudgetLease,
            parentSnap,
          );
          const effectiveParentBudgetLease = parentOwnership.directParentLease;
          const innerParentLease = unwrapInMemoryBudgetLease(effectiveParentBudgetLease);
          const parentRequiresExternalBudget =
            parentSnap?.persistedSpec?.budgetSpec?.externalAuthorityRequired === true;

          if (
            (effectiveParentBudgetLease !== undefined && !innerParentLease) ||
            parentRequiresExternalBudget
          ) {
            throw new CrossAuthorityMigrationError(
              req.parentRunId,
              req.childRunId,
              `Mid-run detachSubRun rejected for parent="${req.parentRunId}" child="${req.childRunId}": parent budget is governed by an independent external BudgetLease without a single-transaction commit point with JournalPort.`,
            );
          }

          // Reconcile hot parent/child if external journal version advanced since last local write.
          if (
            parent &&
            parentSnap &&
            parentSnap.version > parent.getVersionAndEpoch().version &&
            parent.reconcileExternalSnapshot
          ) {
            await parent.reconcileExternalSnapshot(parentSnap);
          }
          if (
            child &&
            childSnap &&
            childSnap.version > child.getVersionAndEpoch().version &&
            child.reconcileExternalSnapshot
          ) {
            await child.reconcileExternalSnapshot(childSnap);
          }

          if (!parentSnap) return rejected("parent_closed");
          const stop = stoppedParent(parentSnap, Date.now());
          if (stop) return rejected(stop);
          if (!childSnap || childSnap.closed) return rejected("child_terminal");
          if (childSnap.facts.some(f => f.type === "cancel_accepted" &&
              f.cascadeParentRunId === req.parentRunId)) return rejected("parent_cancelled");

          const membership = childMembership(parentSnap.facts).get(req.childRunId);
          if (recordedParent(childSnap) !== req.parentRunId || !membership || membership === "failed")
            return rejected("not_foreground_child");

          const childAlreadyDetachedOnJournal = membership === "detached" ||
            childSnap.facts.some(f => f.type === "subrun_promoted_to_background");
          if (link?.detached || childAlreadyDetachedOnJournal) {
            const sameTransferCommitted =
              (link?.detached && link.transferId === req.transferId) ||
              (parentSnap?.facts ?? []).some(
                (f) => f.type === "subrun_detached_from_parent" && f.transferId === req.transferId,
              ) ||
              (childSnap?.facts ?? []).some(
                (f) => f.type === "subrun_promoted_to_background" && f.transferId === req.transferId,
              );
            if (sameTransferCommitted && casAttempt + 1 < maxCasAttempts) {
              continue;
            }
            return rejected("already_detached");
          }

          // The transfer amount, membership and commit preconditions all belong to the sampled pair.
          const originLease = innerParentLease ?? parentOwnership.sharedRootDefaultLease;
          const childLease = budgetAt(req.childRunId, childSnap.writerEpoch, link?.childLease);
          const parentBs = parentSnap?.persistedSpec?.budgetSpec;

          const coordPrep = await this.budgetCoordinator.prepareDetachCoordination({
            backgroundLimits: req.backgroundLimits,
            parentLease: originLease,
            childLease: unwrapInMemoryBudgetLease(childLease),
            ...(parentBs?.rootLeaseId !== undefined ? { rootLeaseId: parentBs.rootLeaseId } : {}),
            parentRunId: req.parentRunId,
            childRunId: req.childRunId,
            transferId: req.transferId,
            controllerId: req.controllerId,
            requestDigest,
            knownSnapshots: new Map([
              ...(parentSnap ? [[req.parentRunId, parentSnap] as const] : []),
              ...(childSnap ? [[req.childRunId, childSnap] as const] : []),
            ]),
          });

          // The cascade can lag its committed cancellation. Every still-bound ancestor
          // participates in this same conditional commit, up to the first prior promotion.
          const now = Date.now();
          for (const ancestor of coordPrep.foregroundAncestors) {
            const reason = stoppedParent(ancestor, now);
            if (reason) return rejected(reason);
          }
          const { preDetachAttemptIds, allocation } = coordPrep;
          const nextParentVersion = parentSnap.version + 1;
          const nextChildVersion = childSnap.version + 1;
          const parentFact: FactEvent = {
            channel: "fact",
            runId: req.parentRunId,
            seq: parent ? parent.nextSeq() : computeSnapshotMaxSeq(parentSnap) + 1,
            version: nextParentVersion,
            type: "subrun_detached_from_parent",
            ...(coordPrep.debitScopeIds && { debitScopeIds: coordPrep.debitScopeIds }),
            transferId: req.transferId,
            childRunId: req.childRunId,
            requestDigest,
            ...allocation,
          };
          let terms: import("./contracts.js").PolicyTerms = { allowedTools: req.backgroundLimits?.allowedTools };
          const epochs: Record<string, number> = Object.create(null);
          for (const { persistedSpec, runId, writerEpoch } of [...coordPrep.foregroundAncestors].reverse().concat(childSnap)) {
            if (!persistedSpec) continue;
            terms = intersectTerms(terms, persistedSpec, true);
            if (runId !== req.childRunId && persistedSpec.policyAuthorityRequired) epochs[runId] = writerEpoch;
          }
          const { policyAuthorityRequired, policyAuthorityId, ...rules } = terms;
          const childFact: FactEvent = {
            channel: "fact",
            runId: req.childRunId,
            seq: child ? child.nextSeq() : computeSnapshotMaxSeq(childSnap) + 1,
            version: nextChildVersion,
            type: "subrun_promoted_to_background",
            transferId: req.transferId,
            parentRunId: req.parentRunId,
            controllerId: req.controllerId,
            requestDigest,
            ...allocation,
            ...(req.backgroundLimits?.deadlineMs !== undefined
              ? { deadlineMs: req.backgroundLimits.deadlineMs }
              : {}),
            ...rules,
            ...(policyAuthorityRequired && { retainedAuthorityId: policyAuthorityId ?? null, retainedPolicyEpochs: epochs }),
            ...(preDetachAttemptIds.length > 0 ? { preDetachAttemptIds } : {}),
            preDetachTransferIds: coordPrep.preDetachTransferIds,
          };

          // 5. Single atomic multi-run conditional journal commit across parent, child, foreground
          //    descendants, and shared budget / transfer coordination streams!
          const readGuards = coordPrep.budgetReadGuards.filter(
            (g) => g.runId !== req.parentRunId && g.runId !== req.childRunId,
          );
          const release = originLease?.[submitting](this.budgetCoordinator.accountingAuthority, crypto.randomUUID(),
            allocation.transferredTokens ?? 0, allocation.transferredCostMicros);
          try {
            await this.journal.commitMultiRun!([
              {
                runId: req.parentRunId,
                expectedVersion: parentSnap.version,
                writerEpoch: parentSnap.writerEpoch,
                entries: [{ kind: "fact", event: parentFact }],
              },
              {
                runId: req.childRunId,
                expectedVersion: childSnap.version,
                writerEpoch: childSnap.writerEpoch,
                entries: [{ kind: "fact", event: childFact }],
              },
              ...readGuards,
              ...coordPrep.operations,
            ]);
          } catch (error) {
            if (error instanceof VersionConflictError || error instanceof StaleWriterEpochError) throw error;
            // A lost acknowledgement is not a failed transfer. Read the
            // original bilateral receipt before returning the funds.
            const observed = await this.readConsistentTransferPairSnapshots(req, requestDigest);
            if (observed.committed) originLease?.ensureCommittedExternalTransfer({
              transferId: req.transferId, childRunId: req.childRunId,
              committedTokens: observed.committed.transferredTokens,
              committedCostMicros: observed.committed.transferredCostMicros,
            });
            throw error;
          } finally {
            release?.(false);
          }

          const detachedLease = originLease?.ensureCommittedExternalTransfer({
            transferId: req.transferId,
            childRunId: req.childRunId,
            committedTokens: parentFact.transferredTokens,
            committedCostMicros: parentFact.transferredCostMicros,
          });
          parent?.syncCommittedVersion(nextParentVersion, parentFact);
          child?.syncCommittedVersion(nextChildVersion, childFact,
            childFact.deadlineMs === undefined ? undefined : await this.journal.snapshot(req.childRunId));
          if (detachedLease && child) child.applyDetachedBudgetLease(detachedLease, req.transferId);
          else if (detachedLease) input.onParkedChildDetached?.(detachedLease, childFact, childSnap);

          if (link) {
            this.detachLink(link, req.transferId, req.controllerId);
          }

          const receipt: DetachSubRunReceipt = {
            transferId: req.transferId,
            parentRunId: req.parentRunId,
            childRunId: req.childRunId,
            detached: true,
            controllerId: req.controllerId,
            ...(parentFact.transferredTokens !== undefined
              ? { transferredTokens: parentFact.transferredTokens }
              : {}),
            ...(parentFact.transferredCostMicros !== undefined
              ? { transferredCostMicros: parentFact.transferredCostMicros }
              : {}),
            parentVersion: nextParentVersion,
            childVersion: nextChildVersion,
          };
          return receipt;
        } catch (casLoopErr) {
          if ((casLoopErr instanceof VersionConflictError || casLoopErr instanceof StaleWriterEpochError) && casAttempt + 1 < maxCasAttempts) {
            await new Promise((r) => setTimeout(r, 10));
            continue;
          }
          throw casLoopErr;
        }
      }
      throw new VersionConflictError(req.childRunId, -1, -1);
    });
  }

  private async readConsistentTransferPairSnapshots(
    req: DetachSubRunRequest,
    requestDigest: string,
  ): Promise<{
    readonly parentSnap: JournalRunSnapshot | undefined;
    readonly childSnap: JournalRunSnapshot | undefined;
    readonly committed: DetachSubRunReceipt | undefined;
  }> {
    let lastParentSnap: JournalRunSnapshot | undefined;
    let lastChildSnap: JournalRunSnapshot | undefined;
    for (let attempt = 0; attempt < 4; attempt++) {
      const [parentSnap, childSnap] = await Promise.all([
        this.journal.snapshot(req.parentRunId),
        this.journal.snapshot(req.childRunId),
      ]);
      lastParentSnap = parentSnap;
      lastChildSnap = childSnap;
      const parentEv = (parentSnap?.facts ?? []).find(
        (f): f is Extract<FactEvent, { type: "subrun_detached_from_parent" }> =>
          f.type === "subrun_detached_from_parent" && f.transferId === req.transferId,
      );
      const childEv = (childSnap?.facts ?? []).find(
        (f): f is Extract<FactEvent, { type: "subrun_promoted_to_background" }> =>
          f.type === "subrun_promoted_to_background" && f.transferId === req.transferId,
      );
      if (!parentEv && !childEv) {
        return { parentSnap, childSnap, committed: undefined };
      }
      if (parentEv && childEv) {
        return {
          parentSnap,
          childSnap,
          committed: this.findCommittedTransferInSnapshots(
            req,
            requestDigest,
            parentSnap?.facts ?? [],
            childSnap?.facts ?? [],
          ),
        };
      }
      // Single-sided observation: if the visible side already points to a DIFFERENT partner run,
      // it is a genuine cross-pair conflict; otherwise a peer `commitMultiRun` landed right between
      // our two `snapshot()` calls — immediately re-read both to observe the atomic post-tx state!
      if (
        (parentEv && parentEv.childRunId !== req.childRunId) ||
        (childEv && childEv.parentRunId !== req.parentRunId)
      ) {
        break;
      }
    }
    return {
      parentSnap: lastParentSnap,
      childSnap: lastChildSnap,
      committed: this.findCommittedTransferInSnapshots(
        req,
        requestDigest,
        lastParentSnap?.facts ?? [],
        lastChildSnap?.facts ?? [],
      ),
    };
  }

  private findCommittedTransferInSnapshots(
    req: DetachSubRunRequest,
    requestDigest: string,
    parentFacts: readonly FactEvent[],
    childFacts: readonly FactEvent[],
  ): DetachSubRunReceipt | undefined {
    const parentEv = parentFacts.find(
      (f): f is Extract<FactEvent, { type: "subrun_detached_from_parent" }> =>
        f.type === "subrun_detached_from_parent" && f.transferId === req.transferId,
    );
    const childEv = childFacts.find(
      (f): f is Extract<FactEvent, { type: "subrun_promoted_to_background" }> =>
        f.type === "subrun_promoted_to_background" && f.transferId === req.transferId,
    );
    if (!parentEv && !childEv) return undefined;

    // Require BOTH bilateral facts AND exact identity + immutable requestDigest consistency!
    if (!parentEv || !childEv) {
      throw new IdempotencyConflictError(
        req.transferId,
        `Transfer "${req.transferId}" was already committed on a different (parentRunId, childRunId) pair.`,
      );
    }
    if (
      parentEv.childRunId !== req.childRunId ||
      childEv.parentRunId !== req.parentRunId ||
      childEv.controllerId !== req.controllerId
    ) {
      throw new IdempotencyConflictError(
        req.transferId,
        `Transfer "${req.transferId}" was already committed for (parent="${childEv.parentRunId}", child="${parentEv.childRunId}", controller="${childEv.controllerId}").`,
      );
    }
    if (
      (parentEv.requestDigest !== undefined && parentEv.requestDigest !== requestDigest) ||
      (childEv.requestDigest !== undefined && childEv.requestDigest !== requestDigest)
    ) {
      throw new IdempotencyConflictError(
        req.transferId,
        `Transfer "${req.transferId}" was already committed with different backgroundLimits or authority parameters.`,
      );
    }

    return {
      transferId: req.transferId,
      parentRunId: req.parentRunId,
      childRunId: req.childRunId,
      detached: true,
      controllerId: childEv.controllerId,
      ...(childEv.transferredTokens !== undefined
        ? { transferredTokens: childEv.transferredTokens }
        : parentEv.transferredTokens !== undefined
          ? { transferredTokens: parentEv.transferredTokens }
          : {}),
      ...(childEv.transferredCostMicros !== undefined
        ? { transferredCostMicros: childEv.transferredCostMicros }
        : parentEv.transferredCostMicros !== undefined
          ? { transferredCostMicros: parentEv.transferredCostMicros }
          : {}),
      parentVersion: parentEv.version,
      childVersion: childEv.version,
    };
  }
}

function resolveDetachParentBudgetOwnership(
  parent: RunTreeParentAccessor | undefined,
  parkedParentBudgetLease: BudgetLease | undefined,
  unverifiedDefaultBudgetLease: BudgetLease | undefined,
  parentSnap: JournalRunSnapshot | undefined,
): {
  readonly directParentLease: BudgetLease | undefined;
  readonly sharedRootDefaultLease: InMemoryBudgetLease | undefined;
} {
  if (parent?.budgetLease) {
    return { directParentLease: parent.budgetLease, sharedRootDefaultLease: undefined };
  }
  if (parkedParentBudgetLease) {
    return { directParentLease: parkedParentBudgetLease, sharedRootDefaultLease: undefined };
  }
  const parentBs = parentSnap?.persistedSpec?.budgetSpec;
  const parentPromoted = (parentSnap?.facts ?? []).some(
    (f) => f.type === "subrun_promoted_to_background",
  );
  if (
    !unverifiedDefaultBudgetLease ||
    !parentBs ||
    parentBs.externalAuthorityRequired === true ||
    parentBs.rootLeaseId === undefined ||
    parentPromoted
  ) {
    return { directParentLease: undefined, sharedRootDefaultLease: undefined };
  }
  const candidateInner = unwrapInMemoryBudgetLease(unverifiedDefaultBudgetLease);
  if (!candidateInner || candidateInner.getRootBudgetInfo().rootLeaseId !== parentBs.rootLeaseId) {
    return { directParentLease: undefined, sharedRootDefaultLease: undefined };
  }
  const targetParentScopeIds = recordedBudgetScopes(parentBs,
    recordedParent(parentSnap) === undefined ? undefined : parentSnap.runId).map(s => s.scopeId);
  const match = candidateInner.findMatchingAncestorForScopes(targetParentScopeIds);
  if (!match) {
    return { directParentLease: undefined, sharedRootDefaultLease: undefined };
  }
  if (match.isExactScope) {
    return { directParentLease: match.node, sharedRootDefaultLease: undefined };
  }
  return { directParentLease: undefined, sharedRootDefaultLease: match.node };
}

function computeSnapshotMaxSeq(snap: JournalRunSnapshot | undefined): number {
  if (!snap) return 0;
  let maxSeq = 0;
  for (const item of snap.items) {
    if (item.seq > maxSeq) maxSeq = item.seq;
  }
  for (const fact of snap.facts) {
    if (fact.seq > maxSeq) maxSeq = fact.seq;
  }
  return maxSeq;
}

function computeDetachRequestDigest(req: DetachSubRunRequest): string {
  const payload = {
    parentRunId: req.parentRunId,
    childRunId: req.childRunId,
    controllerId: req.controllerId,
    targetAuthorityId: req.targetAuthorityId ?? null,
    backgroundLimits: {
      deadlineMs: req.backgroundLimits?.deadlineMs ?? null,
      maxTotalTokens: req.backgroundLimits?.maxTotalTokens ?? null,
      maxCostMicros: req.backgroundLimits?.maxCostMicros ?? null,
      allowedTools: req.backgroundLimits?.allowedTools
        ? [...req.backgroundLimits.allowedTools].sort((a, b) => a.localeCompare(b, "en-US"))
        : null,
    },
  };
  return crypto.createHash("sha256").update(canonicalJsonStringify(payload), "utf8").digest("hex");
}
