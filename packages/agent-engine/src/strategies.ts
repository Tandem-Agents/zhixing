import { bindTextMode, recoverableStrategy } from "./strategy-binding.js";
import type {
  CanonicalItem,
  ContextTransformContext,
  ContextTransformPort,
  ContextTransformResult,
  EngineToolSpec,
  InlineToolDelta,
  ModelTargetDescriptor,
  PolicyGate,
  ProjectedToolDeclaration,
  ToolVisibilityPlan,
  ToolVisibilityStrategy,
} from "./contracts.js";
import {
  computeCompactionBasePrefixDigest,
  computeModelOriginKey,
  sliceFromLatestAdoptedCompaction,
} from "./projector.js";
import { canonicalJsonStringify } from "./schema-validator.js";

// ─── ToolVisibilityStrategy: On-Demand Tool Search (8 -> 800) ───

export interface OnDemandToolSearchOptions {
  /** Catalog size threshold above which on-demand search / defer_loading activates. Default: 24. */
  readonly directExposureThreshold?: number;
  /** Maximum results returned per `tool_search` query. Default: 10. */
  readonly maxSearchResults?: number;
  /** Prefer protocol-native `defer_loading: true` when supported by target model. Default: true. */
  readonly preferNativeDeferLoading?: boolean;
  /** Prefer protocol-native inline tool delta blocks when supported by target model. Default: true. */
  readonly preferInlineToolDeltas?: boolean;
  /** Names always exposed directly regardless of catalog size. */
  readonly alwaysDirectTools?: readonly string[];
}

function toProjectedDeclaration(
  tool: EngineToolSpec,
  deferLoading?: boolean,
): ProjectedToolDeclaration {
  return {
    name: tool.name,
    ...(tool.description !== undefined ? { description: tool.description } : {}),
    schema: tool.schema,
    ...(deferLoading === true || tool.deferLoading === true ? { deferLoading: true } : {}),
  };
}

function tokenizeSearchText(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_]+/u)
    .filter((t) => t.length > 0);
}

function scoreToolBm25(queryTerms: readonly string[], tool: EngineToolSpec): number {
  const docTokens = tokenizeSearchText(`${tool.name} ${tool.description ?? ""}`);
  if (docTokens.length === 0 || queryTerms.length === 0) return 0;
  const freq = new Map<string, number>();
  for (const token of docTokens) {
    freq.set(token, (freq.get(token) ?? 0) + 1);
  }
  let score = 0;
  for (const term of queryTerms) {
    const tf = freq.get(term) ?? 0;
    if (tf > 0) {
      score += (tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * (docTokens.length / 12)));
    } else if (tool.name.toLowerCase().includes(term)) {
      score += 0.6;
    }
  }
  return score;
}

/**
 * Detachable ToolVisibilityStrategy supporting small direct catalogs and 8 -> 800 on-demand discovery:
 *   - Sorts exposed tool declarations deterministically by stable tool name;
 *   - Uses native `defer_loading` / cumulative inline tool deltas relative to the frozen initial top-level
 *     declaration set so stateless requests NEVER lose previously revealed tools on subsequent steps;
 *   - Exposes a deterministic `tool_search` meta-tool for large catalogs;
 *   - Discovery NEVER grants execution permission (real-time PolicyGate + revocation fence enforce at dispatch).
 */
export function createOnDemandToolSearchStrategy(
  options: OnDemandToolSearchOptions = {},
): ToolVisibilityStrategy {
  const threshold = options.directExposureThreshold ?? 24;
  const maxResults = options.maxSearchResults ?? 10;
  const preferNativeDefer = options.preferNativeDeferLoading ?? true;
  const preferInline = options.preferInlineToolDeltas ?? true;
  const alwaysDirect = new Set(options.alwaysDirectTools ?? []);

  const sessionBaselines = new Map<
    string,
    {
      names: Set<string>;
      declarations: ProjectedToolDeclaration[];
      digestByName: Map<string, string>;
    }
  >();
  const MAX_TRACKED_SESSIONS = 256;
  const baselineKey = (ctx: { scopeId?: string; runId?: string }) =>
    ctx.scopeId ? "instance:" + ctx.scopeId : ctx.runId !== undefined ? "run:" + ctx.runId : "__direct__";

  const setBaseline = (
    key: string,
    direct: ProjectedToolDeclaration[],
  ): void => {
    if (!sessionBaselines.has(key) && sessionBaselines.size >= MAX_TRACKED_SESSIONS) {
      const oldest = sessionBaselines.keys().next().value;
      if (oldest !== undefined) sessionBaselines.delete(oldest);
    }
    sessionBaselines.set(key, {
      names: new Set(direct.map((d) => d.name)),
      declarations: direct,
      digestByName: new Map(direct.map((d) => [d.name, canonicalJsonStringify(d)])),
    });
  };

  return recoverableStrategy({
    id: "on-demand-tool-search",
    discoveredToolNamesFromSettlement(settlement) {
      if (settlement.toolName !== "tool_search" || settlement.isError) return [];
      const names: string[] = [];
      for (const part of settlement.content) {
        if (part.type !== "text") continue;
        try {
          const result = JSON.parse(part.text) as { discoveredTools?: unknown };
          if (Array.isArray(result?.discoveredTools)) {
            for (const name of result.discoveredTools) if (typeof name === "string") names.push(name);
          }
        } catch { /* Clipped or opaque results reveal no tools. */ }
      }
      return names;
    },
    onRunClosed(ctx) { sessionBaselines.delete(baselineKey(ctx)); },
    planVisibleTools(ctx): ToolVisibilityPlan {
      const sessionKey = baselineKey(ctx);
      if (ctx.previousCatalogRev === undefined && ctx.step <= 1) {
        sessionBaselines.delete(sessionKey);
      }
      const baseline = sessionBaselines.get(sessionKey);
      const sortedCatalog = [...ctx.catalog].sort((a, b) => a.name.localeCompare(b.name, "en-US"));

      // Small catalog: direct deterministic exposure with zero extra search round-trip.
      if (sortedCatalog.length <= threshold) {
        if (
          preferInline &&
          ctx.target.supportsInlineToolBlocks === true &&
          baseline !== undefined &&
          baseline.names.size > 0
        ) {
          // Check whether ANY retained initial tool changed its declaration in-place (e.g., v1 string -> v2 number).
          // Inline add/remove blocks cannot unambiguously replace an existing top-level tool of the same name,
          // so reset the frozen baseline and emit full updated declarations whenever an in-place change occurs!
          const projectedByName = new Map<string, ProjectedToolDeclaration>();
          let initialDeclarationChanged = false;
          for (const tool of sortedCatalog) {
            const decl = toProjectedDeclaration(tool);
            projectedByName.set(tool.name, decl);
            const prevDigest = baseline.digestByName.get(tool.name);
            if (prevDigest !== undefined && prevDigest !== canonicalJsonStringify(decl)) {
              initialDeclarationChanged = true;
            }
          }

          if (initialDeclarationChanged) {
            const direct = sortedCatalog.map((t) => projectedByName.get(t.name)!);
            setBaseline(sessionKey, direct);
            return {
              catalogRev: ctx.catalogRev,
              visibleTools: direct,
            };
          }

          // Compute cumulative net delta relative to frozen initial top-level snapshot on EVERY step
          // so stateless steps never drop previously added tools!
          const deltas: InlineToolDelta[] = [];
          for (const tool of sortedCatalog) {
            if (!baseline.names.has(tool.name)) {
              deltas.push({ action: "add", tool: projectedByName.get(tool.name)! });
            }
          }
          for (const initialName of [...baseline.names].sort()) {
            if (!projectedByName.has(initialName)) {
              deltas.push({ action: "remove", name: initialName });
            }
          }
          return {
            catalogRev: ctx.catalogRev,
            visibleTools: baseline.declarations,
            ...(deltas.length > 0 ? { inlineToolDeltas: deltas } : {}),
          };
        }

        const direct = sortedCatalog.map((t) => toProjectedDeclaration(t));
        if (baseline === undefined && direct.length > 0) {
          setBaseline(sessionKey, direct);
        }
        return {
          catalogRev: ctx.catalogRev,
          visibleTools: direct,
        };
      }

      // Large catalog (> threshold): native defer_loading when supported, otherwise compact meta tool_search + discovered subset.
      if (preferNativeDefer && ctx.target.supportsNativeDeferLoading === true) {
        const declarations = sortedCatalog.map((tool) => {
          const isDirect = alwaysDirect.has(tool.name) || ctx.discoveredToolNames.has(tool.name);
          return toProjectedDeclaration(tool, !isDirect);
        });
        return {
          catalogRev: ctx.catalogRev,
          visibleTools: declarations,
        };
      }

      const searchTool: EngineToolSpec = {
        name: "tool_search",
        description:
          "Search registered tools by keyword to reveal their schemas for subsequent steps. Discovery does not grant execution permission.",
        schema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Keywords describing the needed tool capability." },
            limit: { type: "integer", minimum: 1, maximum: maxResults },
          },
          required: ["query"],
          additionalProperties: false,
        },
        effectClass: "pure_read",
        conflictDomain: "tool-catalog-search",
        supportsIdempotentReplay: true,
        execute: async (args) => {
          const query = String(args.query ?? "");
          const limit =
            typeof args.limit === "number" && Number.isSafeInteger(args.limit)
              ? Math.min(maxResults, Math.max(1, args.limit))
              : maxResults;
          const terms = tokenizeSearchText(query);
          const ranked = sortedCatalog
            .map((tool) => ({ tool, score: scoreToolBm25(terms, tool) }))
            .filter((entry) => entry.score > 0)
            .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name, "en-US"))
            .slice(0, limit);
          const matchedNames = ranked.map((r) => r.tool.name);
          return {
            kind: "completed",
            content: JSON.stringify({
              discoveredTools: matchedNames,
              matches: ranked.map(({ tool }) => ({
                name: tool.name,
                description: tool.description ?? "",
              })),
            }),
          };
        },
      };

      const exposedTools = sortedCatalog.filter(
        (tool) => alwaysDirect.has(tool.name) || ctx.discoveredToolNames.has(tool.name),
      );
      if (preferInline && ctx.target.supportsInlineToolBlocks === true) {
        const directBase = sortedCatalog.filter((tool) => alwaysDirect.has(tool.name));
        const discoveredOnly = sortedCatalog.filter(
          (tool) => !alwaysDirect.has(tool.name) && ctx.discoveredToolNames.has(tool.name),
        );
        // Emit cumulative discovered set relative to frozen base on EVERY step!
        const deltas: InlineToolDelta[] = discoveredOnly.map((tool) => ({
          action: "add",
          tool: toProjectedDeclaration(tool),
        }));
        return {
          catalogRev: ctx.catalogRev,
          visibleTools: [
            toProjectedDeclaration(searchTool),
            ...directBase.map((t) => toProjectedDeclaration(t)),
          ],
          ...(deltas.length > 0 ? { inlineToolDeltas: deltas } : {}),
          metaTools: [searchTool],
        };
      }

      const visibleDecls: ProjectedToolDeclaration[] = [
        toProjectedDeclaration(searchTool),
        ...exposedTools.map((t) => toProjectedDeclaration(t)),
      ];

      return {
        catalogRev: ctx.catalogRev,
        visibleTools: visibleDecls,
        metaTools: [searchTool],
      };
    },
  }, {
    directExposureThreshold: threshold,
    maxSearchResults: maxResults,
    preferNativeDeferLoading: preferNativeDefer,
    preferInlineToolDeltas: preferInline,
    alwaysDirectTools: [...alwaysDirect].sort(),
  });
}

// ─── ToolVisibilityStrategy: Controlled Batch / Code-Mode Orchestration ───

export interface CodeModeOrchestrationOptions {
  readonly policyGate: PolicyGate;
  readonly maxNestedCallsPerBatch?: number;
  readonly writerEpoch?: number;
}

/**
 * Detachable batch/script orchestration strategy boundary (§4.2 2.3):
 * Exposes a fixed `run_tool_batch` meta-tool and delegates every nested call through
 * `runtimeCtx.invokeNestedTool` so durability, locks, revocation fences, PolicyGate,
 * reauthorization, permits, timeouts, and journal audit facts are enforced identically
 * to direct top-level calls.
 */
export function createCodeModeOrchestrationStrategy(
  options: CodeModeOrchestrationOptions,
): ToolVisibilityStrategy {
  const maxNested = options.maxNestedCallsPerBatch ?? 16;

  return recoverableStrategy({
    id: "code-mode-orchestration",
    policyGate: options.policyGate,
    planVisibleTools(ctx): ToolVisibilityPlan {
      const metaTool: EngineToolSpec = {
        name: "run_tool_batch",
        description:
          "Execute a bounded sequence of registered tool calls in one step; every nested call passes schema, durability, lock, and PolicyGate checks.",
        schema: {
          type: "object",
          properties: {
            calls: {
              type: "array",
              minItems: 1,
              maxItems: maxNested,
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  args: { type: "object" },
                },
                required: ["name", "args"],
                additionalProperties: false,
              },
            },
          },
          required: ["calls"],
          additionalProperties: false,
        },
        effectClass: "external",
        conflictDomain: "*",
        isBatchWrapper: true,
        describeBatch(args) {
          if (this.execute !== metaTool.execute || !Array.isArray(args.calls)) return undefined;
          return args.calls;
        },
        execute: async (batchArgs, runtimeCtx) => {
          const calls = batchArgs.calls as readonly { name: string; args: Record<string, unknown> }[];
          if (runtimeCtx.runBatch) return runtimeCtx.runBatch(calls);
          // A detached declaration cannot reproduce the scheduler's authority,
          // approval or recovery decisions by invoking tools itself.
          return {
            kind: "completed", isError: true,
            content: JSON.stringify({ results: calls.map(({ name }) => ({
              name, status: "denied", output: "Nested calls require a controlled execution context.",
            })) }),
          };
        },
      };

      return {
        catalogRev: ctx.catalogRev,
        visibleTools: [toProjectedDeclaration(metaTool)],
        metaTools: [metaTool],
      };
    },
  }, { maxNestedCallsPerBatch: maxNested });
}

// ─── Detachable ContextTransformPort (Per-Model-Version Compensations) ───

export interface ContextTransformPipelineOptions {
  /** Optional step budget reminder (disabled by default). */
  readonly stepReminder?: {
    readonly enabled: boolean;
    readonly warnAtStep: number;
    readonly modelPattern?: RegExp;
  };
  /** Optional duplicate tool-call repeat detector (disabled by default). */
  readonly repeatCallDetector?: {
    readonly enabled: boolean;
    readonly warnAfterRepeats: number;
    readonly modelPattern?: RegExp;
  };
  /** Speculative background pre-compaction — DEFAULT OFF (§4.2 2.3). */
  readonly speculativePreCompaction?: {
    readonly enabled: boolean;
    readonly triggerRatio?: number;
    readonly summarize?: (items: readonly CanonicalItem[]) => Promise<string>;
    readonly modelPattern?: RegExp;
  };
  /** Weak-model plain-text tool call repair — DEFAULT OFF (§4.2 2.3). Never executes directly. */
  readonly weakModelTextToolRepair?: {
    readonly enabled: boolean;
    readonly modelPattern?: RegExp;
  };
  /** Synchronous overflow summarizer (invoked only on provider context_overflow). */
  readonly summarizeOnOverflow?: (items: readonly CanonicalItem[]) => Promise<string>;
}

function modelMatches(target: ModelTargetDescriptor, pattern?: RegExp): boolean {
  return pattern === undefined || new RegExp(pattern.source, pattern.flags.replace(/[gy]/gu, "")).test(target.model);
}

function sliceReplaceableCompactionPrefix(
  items: readonly CanonicalItem[],
  cutBeforeSeq: number,
): readonly CanonicalItem[] {
  return sliceFromLatestAdoptedCompaction(items).filter(
    (item) => item.kind === "compaction_checkpoint" || item.seq < cutBeforeSeq,
  );
}

function buildDefaultSummary(replaceableItems: readonly CanonicalItem[]): string {
  const lines: string[] = [`Compacted ${replaceableItems.length} earlier items:`];
  for (const item of replaceableItems.slice(-6)) {
    if (item.kind === "compaction_checkpoint") {
      lines.push(`- Prior summary: ${item.summaryText.slice(0, 120)}`);
    } else if (item.kind === "user_input") {
      const txt = item.parts
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join(" ")
        .slice(0, 120);
      lines.push(`- User: ${txt}`);
    } else if (item.kind === "tool_settlement") {
      lines.push(`- Tool ${item.toolName}: ${item.status}`);
    }
  }
  return lines.join("\n");
}

function findSafeCutBeforeSeq(items: readonly CanonicalItem[]): number | undefined {
  let latestCutBeforeSeq = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.kind === "compaction_checkpoint") {
      latestCutBeforeSeq = item.cutBeforeSeq;
      break;
    }
  }
  const active = sliceFromLatestAdoptedCompaction(items);
  if (active.length < 3) return undefined;
  const mid = Math.max(1, Math.floor(active.length / 2));
  const openKeys = new Set<string>();
  for (let i = 0; i < active.length; i++) {
    const item = active[i]!;
    if (item.kind === "assistant_turn") {
      for (const b of item.blocks) {
        if (b.type === "tool_call") openKeys.add(b.callKey);
      }
    } else if (item.kind === "tool_settlement") {
      openKeys.delete(item.callKey);
    }
    if (i >= mid && openKeys.size === 0 && i + 1 < active.length) {
      const nextSeq = active[i + 1]!.seq;
      if (nextSeq > latestCutBeforeSeq) {
        return nextSeq;
      }
    }
  }
  return undefined;
}

/**
 * Detachable ContextTransformPort keeping all model-generation compensations outside core control flow.
 * Toggling any compensation ON/OFF requires 0 lines changed in the core engine.
 */
const MAX_READY_SPECULATIVE_SCOPES = 256;

export function createContextTransformPipeline(
  options: ContextTransformPipelineOptions = {},
): ContextTransformPort {
  const inFlightByScope = new Map<string, number>();
  const readyByScope = new Map<
    string,
    {
      readonly runId?: string;
      readonly candidate: NonNullable<ContextTransformResult["compactionCandidate"]>;
    }
  >();
  const scopesByRunId = new Map<string, Set<string>>();
  const scopeOwner = (ctx: { scopeId?: string; runId?: string }) =>
    ctx.scopeId ? "instance:" + ctx.scopeId : ctx.runId === undefined ? undefined : "run:" + ctx.runId;
  let nextToken = 1;

  // Unambiguous 2-tuple encoding so `(runId="project|east", branchId="main")`
  // and `(runId="project", branchId="east|main")` NEVER collide.
  const makeScopeKey = (runId: string | undefined, branchId: string): string =>
    JSON.stringify([runId ?? null, branchId]);

  const trackRunScope = (runId: string | undefined, scopeKey: string): void => {
    if (runId === undefined) return;
    let set = scopesByRunId.get(runId);
    if (!set) {
      set = new Set<string>();
      scopesByRunId.set(runId, set);
    }
    set.add(scopeKey);
  };

  const untrackRunScopeIfIdle = (runId: string | undefined, scopeKey: string): void => {
    if (runId === undefined) return;
    if (inFlightByScope.has(scopeKey) || readyByScope.has(scopeKey)) return;
    const set = scopesByRunId.get(runId);
    if (!set) return;
    set.delete(scopeKey);
    if (set.size === 0) {
      scopesByRunId.delete(runId);
    }
  };

  const setReadyBounded = (
    scopeKey: string,
    runId: string | undefined,
    candidate: NonNullable<ContextTransformResult["compactionCandidate"]>,
  ): void => {
    if (readyByScope.has(scopeKey)) {
      readyByScope.delete(scopeKey);
    }
    readyByScope.set(scopeKey, { ...(runId !== undefined ? { runId } : {}), candidate });
    trackRunScope(runId, scopeKey);
    while (readyByScope.size > MAX_READY_SPECULATIVE_SCOPES) {
      const oldest = readyByScope.entries().next().value as
        | [string, { readonly runId?: string }]
        | undefined;
      if (oldest === undefined) break;
      readyByScope.delete(oldest[0]);
      untrackRunScopeIfIdle(oldest[1].runId, oldest[0]);
    }
  };

  const repair = options.weakModelTextToolRepair;
  const pattern = repair?.modelPattern;
  const enabled = repair?.enabled === true;
  const filter = pattern && new RegExp(pattern.source, pattern.flags.replace(/[gy]/gu, ""));
  return bindTextMode({
    id: "detachable-context-transform-pipeline",

    async beforeModelStep(ctx: ContextTransformContext): Promise<ContextTransformResult> {
      const extraContextDeltas: { key: string; value: string }[] = [];
      const warnings: string[] = [];

      if (
        options.stepReminder?.enabled &&
        modelMatches(ctx.target, options.stepReminder.modelPattern) &&
        ctx.step >= options.stepReminder.warnAtStep
      ) {
        extraContextDeltas.push({
          key: "step_reminder",
          value: `Step ${ctx.step} reached; converge promptly when sufficient evidence is gathered.`,
        });
      }

      if (
        options.repeatCallDetector?.enabled &&
        modelMatches(ctx.target, options.repeatCallDetector.modelPattern)
      ) {
        const counts = new Map<string, number>();
        for (const item of ctx.items) {
          if (item.kind === "assistant_turn") {
            for (const block of item.blocks) {
              if (block.type === "tool_call") {
                const sig = `${block.name}:${block.argsDigest}`;
                counts.set(sig, (counts.get(sig) ?? 0) + 1);
              }
            }
          }
        }
        for (const [sig, count] of counts) {
          if (count >= options.repeatCallDetector.warnAfterRepeats) {
            warnings.push(`Repeated identical tool call detected (${sig} x${count})`);
            extraContextDeltas.push({
              key: "repeat_call_warning",
              value: `Avoid repeating identical tool call (${sig.split(":")[0]}) ${count} times.`,
            });
            break;
          }
        }
      }

      const branchId = ctx.branchId;
      const scopeKey = makeScopeKey(scopeOwner(ctx), branchId);
      let compactionCandidate: ContextTransformResult["compactionCandidate"];
      const readyForScope = readyByScope.get(scopeKey);
      if (readyForScope) {
        compactionCandidate = readyForScope.candidate;
        readyByScope.delete(scopeKey);
        untrackRunScopeIfIdle(readyForScope.runId, scopeKey);
      }

      // Speculative background pre-compaction (DEFAULT OFF, strictly max 1 in-flight per (runId, branchId)).
      // Computes basePrefixDigest over `seq < cutBeforeSeq` so normal tail appends
      // do NOT invalidate a valid speculative summary, and passes ONLY the replaceable prefix
      // (post-latest-checkpoint items with `seq < cutBeforeSeq`) to custom summarizers.
      if (
        options.speculativePreCompaction?.enabled === true &&
        modelMatches(ctx.target, options.speculativePreCompaction.modelPattern) &&
        !inFlightByScope.has(scopeKey) &&
        ctx.contextWindow &&
        ctx.estimatedInputTokens >=
          ctx.contextWindow * (options.speculativePreCompaction.triggerRatio ?? 0.7)
      ) {
        const cutBeforeSeq = findSafeCutBeforeSeq(ctx.items);
        if (cutBeforeSeq !== undefined) {
          const snapshotItems = [...ctx.items];
          const replaceablePrefix = sliceReplaceableCompactionPrefix(snapshotItems, cutBeforeSeq);
          const basePrefixDigest = computeCompactionBasePrefixDigest(snapshotItems, cutBeforeSeq);
          const summarizeFn = options.speculativePreCompaction.summarize;
          const modelOriginKey = computeModelOriginKey(ctx.target);
          const policyRev = ctx.policyRev;
          const runIdAtLaunch = scopeOwner(ctx);
          const token = nextToken++;
          inFlightByScope.set(scopeKey, token);
          void Promise.resolve()
            .then(async () => {
              const summaryText = summarizeFn
                ? await summarizeFn(replaceablePrefix)
                : buildDefaultSummary(replaceablePrefix);
              return {
                branchId,
                basePrefixDigest,
                modelOriginKey,
                policyRev,
                cutBeforeSeq,
                summaryText,
              };
            })
            .then((cand) => {
              const current = inFlightByScope.get(scopeKey);
              // Only publish if this exact in-flight task is still active (NOT cleared by `onRunClosed`).
              if (current !== token) {
                return undefined;
              }
              inFlightByScope.delete(scopeKey);
              setReadyBounded(scopeKey, runIdAtLaunch, cand);
              return cand;
            })
            .catch(() => {
              const current = inFlightByScope.get(scopeKey);
              if (current === token) {
                inFlightByScope.delete(scopeKey);
                untrackRunScopeIfIdle(runIdAtLaunch, scopeKey);
              }
              return undefined;
            });
          trackRunScope(runIdAtLaunch, scopeKey);
        }
      }

      return {
        ...(extraContextDeltas.length > 0 ? { extraContextDeltas } : {}),
        ...(compactionCandidate ? { compactionCandidate } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    },

    async onContextOverflow(ctx: ContextTransformContext) {
      const cutBeforeSeq = findSafeCutBeforeSeq(ctx.items);
      if (cutBeforeSeq === undefined) return undefined;
      const replaceablePrefix = sliceReplaceableCompactionPrefix(ctx.items, cutBeforeSeq);
      const summaryText = options.summarizeOnOverflow
        ? await options.summarizeOnOverflow(replaceablePrefix)
        : buildDefaultSummary(replaceablePrefix);
      return {
        branchId: ctx.branchId,
        basePrefixDigest: computeCompactionBasePrefixDigest(ctx.items, cutBeforeSeq),
        modelOriginKey: computeModelOriginKey(ctx.target),
        policyRev: ctx.policyRev,
        cutBeforeSeq,
        summaryText,
      };
    },

    afterTextOnlyTurn(ctx) {
      if (
        !enabled || !modelMatches(ctx.target, filter)
      ) {
        return undefined;
      }
      const fenceMatch = /```(?:tool_call|json)\s*([\s\S]*?)```/iu.exec(ctx.text);
      if (!fenceMatch?.[1]) return undefined;
      try {
        const parsed = JSON.parse(fenceMatch[1].trim()) as Record<string, unknown>;
        if (
          parsed &&
          typeof parsed === "object" &&
          !Array.isArray(parsed) &&
          typeof parsed.name === "string" &&
          ctx.allowedToolNames.has(parsed.name) &&
          parsed.arguments &&
          typeof parsed.arguments === "object" &&
          !Array.isArray(parsed.arguments)
        ) {
          return [
            {
              name: parsed.name,
              args: parsed.arguments as Readonly<Record<string, unknown>>,
            },
          ];
        }
      } catch {
        return undefined;
      }
      return undefined;
    },

    onRunClosed(ctx) {
      const owner = scopeOwner(ctx)!;
      const tracked = scopesByRunId.get(owner);
      if (tracked) {
        for (const sk of tracked) {
          readyByScope.delete(sk);
          inFlightByScope.delete(sk);
        }
        scopesByRunId.delete(owner);
      }
      const directKey = makeScopeKey(owner, ctx.branchId);
      readyByScope.delete(directKey);
      inFlightByScope.delete(directKey);
    },
  }, JSON.stringify(enabled ? [true, filter?.source, filter?.flags] : [false]));
}
