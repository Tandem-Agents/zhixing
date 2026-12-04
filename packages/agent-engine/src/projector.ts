import crypto from "node:crypto";
import {
  CapabilityMismatchError,
  type AssistantBlock,
  type CanonicalItem,
  type CompactionCheckpointItem,
  type ContinuationHandle,
  type InlineToolDelta,
  type InputPart,
  type MediaPart,
  type ModelOrigin,
  type ModelPort,
  type ModelTargetDescriptor,
  type ProjectedModelMessage,
  type ProjectedToolDeclaration,
  type ReasoningBlock,
  type TextPart,
  type ToolCallItem,
} from "./contracts.js";
import { canonicalJsonStringify } from "./schema-validator.js";

export interface ProjectionMetrics {
  readonly fullProjectedBytes: number;
  readonly transmittedBytes: number;
  readonly savedBytesRatio: number;
  readonly usedContinuation: boolean;
  readonly prefixDigest: string;
  readonly cacheHitPrefixCount: number;
}

export interface ProjectedSendView {
  readonly messages: readonly ProjectedModelMessage[];
  /** Full projected message history before stateful continuation suffix slicing. */
  readonly fullProjectedMessages: readonly ProjectedModelMessage[];
  readonly fullProjectedMessageCount: number;
  /** Latest compaction checkpoint seq active in this projected view (0 if none). */
  readonly activeCompactionSeq: number;
  readonly continuationToken?: ContinuationHandle;
  readonly metrics: ProjectionMetrics;
  /** Heuristic estimate (informative only); hard budgets MUST use `computeFrozenRequestUpperBoundTokens`. */
  readonly estimatedInputTokens: number;
}

export interface ProjectSendViewInput {
  readonly branchId: string;
  readonly items: readonly CanonicalItem[];
  readonly target: ModelTargetDescriptor;
  readonly catalogRev: string;
  readonly policyRev: string;
  readonly modelPort: ModelPort;
  readonly lossyModalityPolicy: "reject" | "explicit_unread_placeholder";
  readonly systemPrompt?: string;
  /** When true, bypasses all ancestor continuation tokens and projects a clean full-history replay. */
  readonly disableContinuation?: boolean;
}

interface CacheAnchor {
  readonly cacheKey: string;
  readonly targetIdConstraintKey: string;
  readonly modelPort?: ModelPort;
  readonly activeItems: readonly CanonicalItem[];
  readonly itemCount: number;
  readonly compactionSeq: number;
  readonly projectedMessages: ProjectedModelMessage[];
  readonly idMapForward: Map<string, string>;
  readonly idMapReverse: Map<string, string>;
}

interface PreviewIdCache {
  readonly targetIdConstraintKey: string;
  readonly modelPort?: ModelPort;
  readonly compactionSeq: number;
  readonly priorItems: readonly CanonicalItem[];
  readonly turnSeq: number;
  readonly turnCallIdsKey: string;
  readonly idMapForward: Map<string, string>;
  readonly idMapReverse: Map<string, string>;
}

function computeTurnCallIdsKey(turn: Extract<CanonicalItem, { kind: "assistant_turn" }>): string {
  const callIds: string[] = [];
  for (const b of turn.blocks) {
    if (b.type === "tool_call") callIds.push(b.providerCallId);
  }
  return JSON.stringify(callIds);
}

function sameItemToolCallIdentity(a: CanonicalItem, b: CanonicalItem): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind || a.seq !== b.seq) return false;
  if (a.kind === "assistant_turn" && b.kind === "assistant_turn") {
    return computeTurnCallIdsKey(a) === computeTurnCallIdsKey(b);
  }
  if (a.kind === "tool_settlement" && b.kind === "tool_settlement") {
    return a.providerCallId === b.providerCallId;
  }
  return true;
}

function isSameCanonicalPrefix(
  prefix: readonly CanonicalItem[],
  full: readonly CanonicalItem[],
): boolean {
  if (full.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (!sameItemToolCallIdentity(prefix[i]!, full[i]!)) return false;
  }
  return true;
}

function compileStatelessPattern(pattern?: RegExp): RegExp | undefined {
  if (!pattern) return undefined;
  return new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ""));
}

function computeTargetIdConstraintKey(target: ModelTargetDescriptor): string {
  const patKey = target.toolCallIdPattern
    ? `${target.toolCallIdPattern.source}/${target.toolCallIdPattern.flags.replace(/[gy]/g, "").split("").sort().join("")}`
    : "";
  return `${computeModelOriginKey(target)}|${target.maxToolCallIdLength ?? ""}|${patKey}`;
}

/**
 * Compute stable origin identity key for same-origin reasoning fidelity and compaction fences.
 */
export function computeModelOriginKey(origin: ModelOrigin): string {
  return `${origin.protocol}|${origin.provider}|${origin.endpoint}|${origin.authDomain}|${origin.model}`;
}

export function isSameReasoningOrigin(a: ModelOrigin, b: ModelOrigin): boolean {
  return (
    a.protocol === b.protocol &&
    a.provider === b.provider &&
    a.endpoint === b.endpoint &&
    a.authDomain === b.authDomain &&
    a.model === b.model
  );
}

/**
 * Compute the exact SHA-256 prefix digest covered by a stateful `ContinuationHandle`
 * (`systemPrompt` + `fullProjectedMessages.slice(0, count)`).
 */
export function computeContinuationPrefixDigest(
  systemPrompt: string | undefined,
  prefixMessages: readonly ProjectedModelMessage[],
): string {
  return crypto
    .createHash("sha256")
    .update(
      canonicalJsonStringify({
        systemPrompt: systemPrompt ?? "",
        messages: prefixMessages,
      }),
      "utf8",
    )
    .digest("hex");
}

/**
 * Compute the compaction base prefix digest strictly over the items being replaced (`seq < cutBeforeSeq`),
 * so normal tail appends after `cutBeforeSeq` do NOT invalidate a valid speculative pre-compaction summary!
 */
export function computeCompactionBasePrefixDigest(
  items: readonly CanonicalItem[],
  cutBeforeSeq: number,
): string {
  const coveredPrefix = items.filter((item) => item.seq < cutBeforeSeq);
  return crypto
    .createHash("sha256")
    .update(canonicalJsonStringify(coveredPrefix), "utf8")
    .digest("hex");
}

export function requestContainsMediaParts(messages: readonly ProjectedModelMessage[]): boolean {
  for (const msg of messages) {
    for (const block of msg.blocks) {
      if (block.type === "media") return true;
      if (block.type === "tool_result" && block.content.some((p) => p.type === "media")) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Conservative, verifiable byte-level BPE worst-case input token upper bound over the COMPLETE
 * frozen outbound request (`systemPrompt`, full projected messages, visible tools, inline deltas,
 * and toolChoice). Every byte-level BPE tokenizer encodes each UTF-8 byte into at most 1 token,
 * plus bounded per-message / per-tool structural framing overhead.
 */
export function computeFrozenRequestUpperBoundTokens(input: {
  readonly systemPrompt?: string;
  readonly fullProjectedMessages: readonly ProjectedModelMessage[];
  readonly tools: readonly ProjectedToolDeclaration[];
  readonly inlineToolDeltas?: readonly InlineToolDelta[];
  readonly toolChoice?: "auto" | "none" | "any" | { readonly type: "tool"; readonly name: string };
}): number {
  const frozenCanonical = canonicalJsonStringify({
    systemPrompt: input.systemPrompt ?? "",
    messages: input.fullProjectedMessages,
    tools: input.tools,
    ...(input.inlineToolDeltas && input.inlineToolDeltas.length > 0
      ? { inlineToolDeltas: input.inlineToolDeltas }
      : {}),
    ...(input.toolChoice !== undefined ? { toolChoice: input.toolChoice } : {}),
  });
  const totalBytes = Buffer.byteLength(frozenCanonical, "utf8");
  const framingOverhead =
    64 +
    input.fullProjectedMessages.length * 16 +
    input.tools.length * 32 +
    (input.inlineToolDeltas?.length ?? 0) * 32;
  return totalBytes + framingOverhead;
}

/**
 * Warm incremental SendViewProjector (§4.2 2.1, 2.2, 2.3):
 *   - Strictly read-only over immutable `CanonicalItem[]`;
 *   - Appends `context_delta` only at the step tail (zero head/history mutation -> 100% prefix stability);
 *   - Preserves same-origin reasoning signatures/encrypted blocks verbatim;
 *   - Strips foreign reasoning & bijectively remaps constrained tool IDs across model switches;
 *   - Enforces pre-send modality gate against BOTH target capabilities AND `ModelPort.supportsModality`
 *     (`CapabilityMismatchError` by default, zero consumption);
 *   - Verifies exact prefix digest equivalence before adopting stateful `ContinuationHandle`
 *     (forces full replay whenever compaction or prefix drift occurs!).
 */
export class SendViewProjector {
  private anchor: CacheAnchor | undefined;
  private lastPreview: PreviewIdCache | undefined;

  /**
   * Returns a shallow-isolated projector copy sharing the current immutable prefix cache anchor
   * so speculative/staged projection never mutates the live projector anchor before delivery.
   */
  clone(): SendViewProjector {
    const copy = new SendViewProjector();
    if (this.anchor) {
      copy.anchor = {
        cacheKey: this.anchor.cacheKey,
        targetIdConstraintKey: this.anchor.targetIdConstraintKey,
        ...(this.anchor.modelPort ? { modelPort: this.anchor.modelPort } : {}),
        activeItems: [...this.anchor.activeItems],
        itemCount: this.anchor.itemCount,
        compactionSeq: this.anchor.compactionSeq,
        projectedMessages: [...this.anchor.projectedMessages],
        idMapForward: new Map(this.anchor.idMapForward),
        idMapReverse: new Map(this.anchor.idMapReverse),
      };
    }
    if (this.lastPreview) {
      copy.lastPreview = {
        targetIdConstraintKey: this.lastPreview.targetIdConstraintKey,
        ...(this.lastPreview.modelPort ? { modelPort: this.lastPreview.modelPort } : {}),
        compactionSeq: this.lastPreview.compactionSeq,
        priorItems: [...this.lastPreview.priorItems],
        turnSeq: this.lastPreview.turnSeq,
        turnCallIdsKey: this.lastPreview.turnCallIdsKey,
        idMapForward: new Map(this.lastPreview.idMapForward),
        idMapReverse: new Map(this.lastPreview.idMapReverse),
      };
    }
    return copy;
  }

  project(input: ProjectSendViewInput): ProjectedSendView {
    const latestCompaction = findLatestCompaction(input.items);
    const activeCompactionSeq = latestCompaction?.seq ?? 0;
    const activeItems = sliceFromLatestAdoptedCompaction(input.items);
    const targetIdConstraintKey = computeTargetIdConstraintKey(input.target);
    const cacheKey = `${input.branchId}|${input.target.authDomain}|${targetIdConstraintKey}|${input.catalogRev}|${input.policyRev}|${input.lossyModalityPolicy}|${activeCompactionSeq}`;

    let startIndex = 0;
    let projected: ProjectedModelMessage[] = [];
    let idMapForward = new Map<string, string>();
    let idMapReverse = new Map<string, string>();
    let cacheHitPrefixCount = 0;

    if (
      this.anchor &&
      this.anchor.cacheKey === cacheKey &&
      this.anchor.modelPort === input.modelPort &&
      this.anchor.compactionSeq === activeCompactionSeq &&
      activeItems.length >= this.anchor.itemCount &&
      isSameCanonicalPrefix(this.anchor.activeItems, activeItems)
    ) {
      startIndex = this.anchor.itemCount;
      projected = [...this.anchor.projectedMessages];
      idMapForward = new Map(this.anchor.idMapForward);
      idMapReverse = new Map(this.anchor.idMapReverse);
      cacheHitPrefixCount = this.anchor.projectedMessages.length;
    }

    // Reuse warm IDs allocated by the immediately preceding `previewAssistantTurnMessage`
    // ONLY at the exact frontier (`priorItems.length === startIndex`), preventing any older stale preview
    // from overwriting a newer `anchor.idMapForward`/`idMapReverse` after a non-`responseId` turn.
    if (
      this.lastPreview &&
      this.lastPreview.priorItems.length === startIndex &&
      this.lastPreview.targetIdConstraintKey === targetIdConstraintKey &&
      this.lastPreview.modelPort === input.modelPort &&
      this.lastPreview.compactionSeq === activeCompactionSeq &&
      activeItems.length > startIndex &&
      isSameCanonicalPrefix(this.lastPreview.priorItems, activeItems)
    ) {
      const nextTurn = activeItems[startIndex]!;
      if (
        nextTurn.kind === "assistant_turn" &&
        nextTurn.seq === this.lastPreview.turnSeq &&
        computeTurnCallIdsKey(nextTurn) === this.lastPreview.turnCallIdsKey
      ) {
        idMapForward = new Map(this.lastPreview.idMapForward);
        idMapReverse = new Map(this.lastPreview.idMapReverse);
      }
    }

    const supportedModalities = new Set(input.target.supportedModalities ?? []);
    const mapToolCallId = (rawId: string): string =>
      remapToolCallIdDeterministically(
        rawId,
        input.target,
        idMapForward,
        idMapReverse,
        input.modelPort,
      );

    const projectPartsWithModalityGate = (parts: readonly InputPart[]): InputPart[] => {
      const out: InputPart[] = [];
      for (const part of parts) {
        if (part.type === "text") {
          out.push(part);
          continue;
        }
        const targetSupports = supportedModalities.has(part.modality);
        const transportSupports = input.modelPort.supportsModality
          ? input.modelPort.supportsModality(part.modality, part.media, input.target)
          : true;
        if (targetSupports && transportSupports) {
          out.push(part);
          continue;
        }
        if (input.lossyModalityPolicy === "explicit_unread_placeholder") {
          out.push({
            type: "text",
            text: `[Attachment not read by model ${input.target.model}: ${part.media.mediaId} (${part.media.mediaType}, ${part.media.byteLength} bytes)]`,
          });
          continue;
        }
        throw new CapabilityMismatchError(
          part.modality,
          input.target.model,
          !targetSupports
            ? `Model "${input.target.model}" does not support input modality "${part.modality}"; request rejected before dispatch with zero consumption.`
            : `Transport for "${input.target.protocol}" cannot wire-encode input modality "${part.modality}"; request rejected before dispatch with zero consumption.`,
        );
      }
      return out;
    };

    for (let i = startIndex; i < activeItems.length; i++) {
      const item = activeItems[i]!;
      switch (item.kind) {
        case "compaction_checkpoint": {
          projected.push({
            role: "user",
            blocks: [{ type: "text", text: `[Compacted context summary]\n${item.summaryText}` }],
          });
          break;
        }
        case "user_input": {
          const safeParts = projectPartsWithModalityGate(item.parts);
          projected.push({ role: "user", blocks: safeParts });
          break;
        }
        case "context_delta": {
          projected.push({
            role: "user",
            blocks: [
              {
                type: "text",
                text: `<context-delta key="${item.key}">${item.value}</context-delta>`,
              },
            ],
          });
          break;
        }
        case "assistant_turn": {
          const outBlocks = projectAssistantTurnBlocks(item.blocks, input.target, mapToolCallId);
          if (outBlocks.length > 0) {
            projected.push({ role: "assistant", blocks: outBlocks });
          }
          break;
        }
        case "tool_settlement": {
          const safeParts = projectPartsWithModalityGate(item.content);
          const mappedId = mapToolCallId(item.providerCallId);
          const splitErrorMedia =
            item.isError &&
            input.target.forbidsMediaInErrorToolResult === true &&
            safeParts.some((p) => p.type === "media");

          if (splitErrorMedia) {
            const textOnly = safeParts.filter((p): p is TextPart => p.type === "text");
            const mediaOnly = safeParts.filter((p): p is MediaPart => p.type === "media");
            projected.push({
              role: "user",
              blocks: [
                {
                  type: "tool_result",
                  toolCallId: mappedId,
                  toolName: item.toolName,
                  content:
                    textOnly.length > 0
                      ? textOnly
                      : [{ type: "text", text: "[Tool error included media attachment below]" }],
                  isError: true,
                },
                ...mediaOnly,
              ],
            });
          } else {
            projected.push({
              role: "user",
              blocks: [
                {
                  type: "tool_result",
                  toolCallId: mappedId,
                  toolName: item.toolName,
                  content: safeParts,
                  isError: item.isError,
                },
              ],
            });
          }
          break;
        }
      }
    }

    this.anchor = {
      cacheKey,
      targetIdConstraintKey,
      modelPort: input.modelPort,
      activeItems: [...activeItems],
      itemCount: activeItems.length,
      compactionSeq: activeCompactionSeq,
      projectedMessages: [...projected],
      idMapForward,
      idMapReverse,
    };
    if (
      this.lastPreview &&
      (this.lastPreview.priorItems.length < activeItems.length ||
        this.lastPreview.targetIdConstraintKey !== targetIdConstraintKey ||
        this.lastPreview.modelPort !== input.modelPort ||
        this.lastPreview.compactionSeq !== activeCompactionSeq)
    ) {
      this.lastPreview = undefined;
    }

    // Stateful continuation eligibility requires BOTH origin compatibility AND exact prefix equivalence!
    let continuationToken: ContinuationHandle | undefined;
    let transmittedMessages: readonly ProjectedModelMessage[] = projected;
    if (input.disableContinuation !== true) {
      for (let i = activeItems.length - 1; i >= 0; i--) {
        const item = activeItems[i]!;
        if (item.kind === "assistant_turn") {
          const handle = item.continuationToken;
          if (
            handle &&
            handle.projectedItemCount > 0 &&
            handle.projectedItemCount < projected.length &&
            (handle.compactionSeq ?? 0) === activeCompactionSeq &&
            activeCompactionSeq <= item.seq &&
            input.modelPort.canContinue(handle.origin, input.target)
          ) {
            const currentPrefixDigest = computeContinuationPrefixDigest(
              input.systemPrompt,
              projected.slice(0, handle.projectedItemCount),
            );
            const prefixVerified =
              handle.prefixDigest !== undefined
                ? handle.prefixDigest === currentPrefixDigest
                : activeCompactionSeq === 0;
            if (prefixVerified) {
              continuationToken = handle;
              transmittedMessages = projected.slice(handle.projectedItemCount);
            }
          }
          break;
        }
      }
    }

    const fullCanonical = canonicalJsonStringify({
      systemPrompt: input.systemPrompt ?? "",
      messages: projected,
    });
    const fullProjectedBytes = Buffer.byteLength(fullCanonical, "utf8");
    const transmittedCanonical = canonicalJsonStringify({
      ...(continuationToken
        ? { previousResponseId: continuationToken.responseId }
        : { systemPrompt: input.systemPrompt ?? "" }),
      messages: transmittedMessages,
    });
    const transmittedBytes = Buffer.byteLength(transmittedCanonical, "utf8");
    const savedBytesRatio =
      fullProjectedBytes > 0
        ? Math.max(0, (fullProjectedBytes - transmittedBytes) / fullProjectedBytes)
        : 0;
    const prefixDigest = crypto.createHash("sha256").update(fullCanonical).digest("hex");
    const estimatedInputTokens = Math.max(1, Math.ceil(fullProjectedBytes / 4));

    return {
      messages: transmittedMessages,
      fullProjectedMessages: projected,
      fullProjectedMessageCount: projected.length,
      activeCompactionSeq,
      ...(continuationToken ? { continuationToken } : {}),
      metrics: {
        fullProjectedBytes,
        transmittedBytes,
        savedBytesRatio,
        usedContinuation: continuationToken !== undefined,
        prefixDigest,
        cacheHitPrefixCount,
      },
      estimatedInputTokens,
    };
  }

  /**
   * Project a freshly finalized `AssistantTurnItem` using the active projector's exact tool-call ID
   * mapping so `ContinuationHandle.prefixDigest` matches the next step's projection byte-for-byte.
   */
  previewAssistantTurnMessage(
    item: Extract<CanonicalItem, { kind: "assistant_turn" }>,
    target: ModelTargetDescriptor,
    options?: {
      readonly modelPort?: ModelPort;
      readonly historyItems?: readonly CanonicalItem[];
    },
  ): ProjectedModelMessage | undefined {
    const effectivePort = options?.modelPort ?? this.anchor?.modelPort;
    const targetConstraintKey = computeTargetIdConstraintKey(target);

    let priorCompactionSeq = 0;
    let activePrior: readonly CanonicalItem[] = [];
    if (options?.historyItems !== undefined) {
      const latestCp = findLatestCompaction(options.historyItems);
      priorCompactionSeq = latestCp?.seq ?? 0;
      activePrior = sliceFromLatestAdoptedCompaction(options.historyItems);
    } else if (this.anchor !== undefined) {
      priorCompactionSeq = this.anchor.compactionSeq;
      activePrior = this.anchor.activeItems;
    }

    // Reuse warm anchor ID map whenever `(target, modelPort, compactionSeq)` matches AND
    // `this.anchor.activeItems` is a prefix of `activePrior`, encoding ONLY incremental tail items (0 on warm steps)!
    const anchorIsPrefix =
      this.anchor !== undefined &&
      this.anchor.targetIdConstraintKey === targetConstraintKey &&
      this.anchor.modelPort === effectivePort &&
      this.anchor.compactionSeq === priorCompactionSeq &&
      isSameCanonicalPrefix(this.anchor.activeItems, activePrior);

    const idMapForward = new Map(anchorIsPrefix ? this.anchor!.idMapForward : []);
    const idMapReverse = new Map(anchorIsPrefix ? this.anchor!.idMapReverse : []);
    const mapId = (rawId: string): string =>
      remapToolCallIdDeterministically(rawId, target, idMapForward, idMapReverse, effectivePort);

    const priorStartIndex = anchorIsPrefix ? this.anchor!.activeItems.length : 0;
    for (let i = priorStartIndex; i < activePrior.length; i++) {
      const hist = activePrior[i]!;
      if (hist.kind === "assistant_turn") {
        for (const b of hist.blocks) {
          if (b.type === "tool_call") {
            mapId(b.providerCallId);
          }
        }
      } else if (hist.kind === "tool_settlement") {
        mapId(hist.providerCallId);
      }
    }

    const outBlocks = projectAssistantTurnBlocks(item.blocks, target, mapId);

    this.lastPreview = {
      targetIdConstraintKey: targetConstraintKey,
      ...(effectivePort ? { modelPort: effectivePort } : {}),
      compactionSeq: priorCompactionSeq,
      priorItems: [...activePrior],
      turnSeq: item.seq,
      turnCallIdsKey: computeTurnCallIdsKey(item),
      idMapForward: new Map(idMapForward),
      idMapReverse: new Map(idMapReverse),
    };

    return outBlocks.length > 0 ? { role: "assistant", blocks: outBlocks } : undefined;
  }

  /**
   * Version-fenced compaction adoption checkpoint (§4.2 2.3):
   * Verifies (branchId, basePrefixDigest over `seq < cutBeforeSeq`, modelOriginKey, policyRev),
   * non-regressing cutpoint, atomic tool_call/tool_settlement pairing boundary, and tail budget.
   */
  validateCompactionCandidate(input: {
    readonly items: readonly CanonicalItem[];
    readonly branchId: string;
    readonly basePrefixDigest: string;
    readonly modelOriginKey: string;
    readonly policyRev: string;
    readonly candidate: {
      readonly branchId: string;
      readonly basePrefixDigest: string;
      readonly modelOriginKey: string;
      readonly policyRev: string;
      readonly cutBeforeSeq: number;
      readonly summaryText: string;
    };
    readonly maxTailTokens?: number;
  }): { readonly valid: boolean; readonly reason?: string } {
    const c = input.candidate;
    if (c.branchId !== input.branchId) {
      return { valid: false, reason: "compaction_branch_mismatch" };
    }
    if (c.basePrefixDigest !== input.basePrefixDigest) {
      return { valid: false, reason: "compaction_prefix_digest_stale" };
    }
    if (c.modelOriginKey !== input.modelOriginKey) {
      return { valid: false, reason: "compaction_model_origin_mismatch" };
    }
    if (c.policyRev !== input.policyRev) {
      return { valid: false, reason: "compaction_policy_rev_stale" };
    }
    if (!c.summaryText || c.summaryText.trim().length === 0) {
      return { valid: false, reason: "compaction_empty_summary" };
    }

    const latestAdopted = findLatestCompaction(input.items);
    if (latestAdopted && c.cutBeforeSeq <= latestAdopted.cutBeforeSeq) {
      return { valid: false, reason: "compaction_cutpoint_regression" };
    }

    const cutToolCallKeys = new Set<string>();
    for (const item of input.items) {
      if (item.seq < c.cutBeforeSeq && item.kind === "assistant_turn") {
        for (const block of item.blocks) {
          if (block.type === "tool_call") cutToolCallKeys.add(block.callKey);
        }
      }
      if (item.seq >= c.cutBeforeSeq && item.kind === "tool_settlement") {
        if (cutToolCallKeys.has(item.callKey)) {
          return { valid: false, reason: "compaction_splits_tool_call_pair" };
        }
      }
    }

    if (input.maxTailTokens !== undefined) {
      const tailItems = input.items.filter(
        (i) => i.kind !== "compaction_checkpoint" && i.seq >= c.cutBeforeSeq,
      );
      const tailTokens =
        estimateTextTokens(c.summaryText) + estimateCanonicalItemsTokens(tailItems);
      if (tailTokens > input.maxTailTokens) {
        return { valid: false, reason: "compaction_tail_exceeds_budget" };
      }
    }

    return { valid: true };
  }
}

const BASE62_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
const LOWER_ALPHA_ALPHABET = "abcdefghijklmnopqrstuvwxyz";
const UPPER_ALPHA_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const LOWER_ALNUM_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";
const UPPER_ALNUM_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const HEX_UPPER_ALPHABET = "0123456789ABCDEF";
const DIGITS_ALPHABET = "0123456789";

function encodeAlphabetDeterministic(seed: string, length: number, alphabet: string): string {
  let out = "";
  let counter = 0;
  while (out.length < length) {
    const digest = crypto.createHash("sha256").update(`${seed}#${counter++}`, "utf8").digest();
    for (const byte of digest) {
      out += alphabet[byte % alphabet.length]!;
      if (out.length >= length) break;
    }
  }
  return out;
}

function extractAnchoredLiteralPrefix(pattern?: RegExp): string | undefined {
  if (!pattern) return undefined;
  // Extract an anchored literal prefix before character classes / groups / escapes / wildcards
  // e.g. `^call_[A-Z]{8}$` -> `"call_"`, `^toolu_[a-z0-9]{12}$` -> `"toolu_"`.
  const match = /^\^(?:\\b)?([A-Za-z0-9_.:-]+)(?=\[|\(|\\|\.)/.exec(pattern.source);
  return match?.[1];
}

function extractAnchoredLiteralSuffix(pattern?: RegExp): string | undefined {
  if (!pattern) return undefined;
  // Extract an anchored literal suffix after a character class / group / quantifier
  // e.g. `^call_[a-z]{6}_v1$` -> `"_v1"`.
  const match = /(?:\]|\}|\)|\+|\*|\?)([A-Za-z0-9_.:-]+)\$$/.exec(pattern.source);
  return match?.[1];
}

function remapToolCallIdDeterministically(
  rawId: string,
  target: ModelTargetDescriptor,
  idMapForward: Map<string, string>,
  idMapReverse: Map<string, string>,
  modelPort?: ModelPort,
): string {
  const existing = idMapForward.get(rawId);
  if (existing !== undefined) return existing;

  const maxLen =
    target.maxToolCallIdLength !== undefined
      ? Math.max(1, Math.floor(target.maxToolCallIdLength))
      : undefined;
  const pattern = compileStatelessPattern(target.toolCallIdPattern);

  const fitsTarget = (candidate: string): boolean => {
    if (candidate.length === 0) return false;
    if (maxLen !== undefined && candidate.length > maxLen) return false;
    if (pattern !== undefined && !pattern.test(candidate)) return false;
    return true;
  };

  if (fitsTarget(rawId) && !idMapReverse.has(rawId)) {
    idMapForward.set(rawId, rawId);
    idMapReverse.set(rawId, rawId);
    return rawId;
  }

  // Optional adapter-owned deterministic encoder (validated against exact length, stateless pattern, and bijection).
  if (modelPort?.formatToolCallId) {
    for (let attempt = 0; attempt < 128; attempt++) {
      const custom = modelPort.formatToolCallId({ rawId, attempt, target });
      if (typeof custom === "string" && fitsTarget(custom) && !idMapReverse.has(custom)) {
        idMapForward.set(rawId, custom);
        idMapReverse.set(custom, rawId);
        return custom;
      }
    }
  }

  const maxTotalLen = Math.min(maxLen ?? 64, 64);
  const extractedPrefix = extractAnchoredLiteralPrefix(pattern);
  const prefixes: string[] = [];
  const pushPrefix = (pfx: string): void => {
    if (pfx.length >= maxTotalLen) return;
    if (!prefixes.includes(pfx)) prefixes.push(pfx);
  };
  if (extractedPrefix !== undefined) {
    pushPrefix(extractedPrefix);
  }
  for (const std of ["", "call_", "tc_", "toolu_", "id_"]) {
    pushPrefix(std);
  }

  const extractedSuffix = extractAnchoredLiteralSuffix(pattern);
  const suffixes: string[] = [];
  if (extractedSuffix !== undefined && extractedSuffix.length < maxTotalLen) {
    suffixes.push(extractedSuffix);
  }
  if (!suffixes.includes("")) {
    suffixes.push("");
  }

  const buildBodyLengths = (maxBody: number): number[] => {
    const out: number[] = [];
    const pushLen = (len: number): void => {
      if (len < 1 || len > maxBody) return;
      if (!out.includes(len)) out.push(len);
    };
    for (const preferred of [8, 9, 12, 16, 24, 32, maxBody, 6, 4]) {
      pushLen(preferred);
    }
    for (let len = 1; len <= maxBody; len++) {
      pushLen(len);
    }
    return out;
  };

  type SuffixMode =
    | "alpha_base62"
    | "upper_alpha_base62"
    | "base62"
    | "lower_alnum"
    | "upper_alnum"
    | "lower_alpha"
    | "upper_alpha"
    | "hex_lower"
    | "hex_upper"
    | "digits";
  const modes: readonly SuffixMode[] = [
    "alpha_base62",
    "upper_alpha_base62",
    "base62",
    "lower_alnum",
    "upper_alnum",
    "lower_alpha",
    "upper_alpha",
    "hex_lower",
    "hex_upper",
    "digits",
  ];

  const makeBody = (mode: SuffixMode, seed: string, len: number): string => {
    switch (mode) {
      case "alpha_base62": {
        const body = encodeAlphabetDeterministic(seed, len, BASE62_ALPHABET);
        const leadByte = crypto.createHash("sha256").update(`lead|${seed}`, "utf8").digest()[0]!;
        return `${LOWER_ALPHA_ALPHABET[leadByte % LOWER_ALPHA_ALPHABET.length]!}${body.slice(1)}`;
      }
      case "upper_alpha_base62": {
        const body = encodeAlphabetDeterministic(seed, len, BASE62_ALPHABET);
        const leadByte = crypto.createHash("sha256").update(`ulead|${seed}`, "utf8").digest()[0]!;
        return `${UPPER_ALPHA_ALPHABET[leadByte % UPPER_ALPHA_ALPHABET.length]!}${body.slice(1)}`;
      }
      case "base62":
        return encodeAlphabetDeterministic(seed, len, BASE62_ALPHABET);
      case "lower_alnum":
        return encodeAlphabetDeterministic(`lan|${seed}`, len, LOWER_ALNUM_ALPHABET);
      case "upper_alnum":
        return encodeAlphabetDeterministic(`uan|${seed}`, len, UPPER_ALNUM_ALPHABET);
      case "lower_alpha":
        return encodeAlphabetDeterministic(`la|${seed}`, len, LOWER_ALPHA_ALPHABET);
      case "upper_alpha":
        return encodeAlphabetDeterministic(`ua|${seed}`, len, UPPER_ALPHA_ALPHABET);
      case "hex_lower":
        return crypto
          .createHash("sha256")
          .update(`hex|${seed}`, "utf8")
          .digest("hex")
          .repeat(Math.ceil(len / 64))
          .slice(0, len);
      case "hex_upper":
        return encodeAlphabetDeterministic(`uhex|${seed}`, len, HEX_UPPER_ALPHABET);
      case "digits":
        return encodeAlphabetDeterministic(`dig|${seed}`, len, DIGITS_ALPHABET);
    }
  };

  for (const prefix of prefixes) {
    for (const suffix of suffixes) {
      const maxBody = maxTotalLen - prefix.length - suffix.length;
      if (maxBody < 1) continue;
      const bodyLengths = buildBodyLengths(maxBody);
      for (const bodyLen of bodyLengths) {
        for (const mode of modes) {
          const probe0 = `${prefix}${makeBody(mode, `${rawId}|p=${prefix}|s=${suffix}|l=${bodyLen}|m=${mode}|try=0`, bodyLen)}${suffix}`;
          if (!fitsTarget(probe0)) continue;
          if (!idMapReverse.has(probe0)) {
            idMapForward.set(rawId, probe0);
            idMapReverse.set(probe0, rawId);
            return probe0;
          }
          // Collision resolution under tight length constraints while preserving target regex compliance.
          for (let attempt = 1; attempt < 128; attempt++) {
            const cand = `${prefix}${makeBody(mode, `${rawId}|p=${prefix}|s=${suffix}|l=${bodyLen}|m=${mode}|try=${attempt}`, bodyLen)}${suffix}`;
            if (fitsTarget(cand) && !idMapReverse.has(cand)) {
              idMapForward.set(rawId, cand);
              idMapReverse.set(cand, rawId);
              return cand;
            }
          }
        }
      }
    }
  }

  throw new CapabilityMismatchError(
    "tool_call_id",
    target.model,
    `Cannot deterministically remap toolCallId "${rawId}" to satisfy target pattern/length constraints.`,
  );
}

function estimateTextTokens(text: string): number {
  const bytes = Buffer.byteLength(text, "utf8");
  return bytes === 0 ? 0 : Math.ceil(bytes / 4);
}

function estimateMediaTokens(byteLength: number): number {
  const safeBytes = Number.isFinite(byteLength) && byteLength > 0 ? byteLength : 0;
  return Math.min(1600, Math.max(85, Math.ceil(safeBytes / 750)));
}

function sanitizePartsForTokenEstimate(
  parts: readonly InputPart[],
  mediaTokenAcc: { total: number },
): readonly unknown[] {
  return parts.map((part) => {
    if (part.type !== "media") return part;
    mediaTokenAcc.total += estimateMediaTokens(part.media.byteLength);
    const { inlineDataBase64: _omitBase64, ...mediaMeta } = part.media;
    return {
      type: "media",
      modality: part.modality,
      media: mediaMeta,
    };
  });
}

function estimateCanonicalItemsTokens(items: readonly CanonicalItem[]): number {
  if (items.length === 0) return 0;
  const mediaTokenAcc = { total: 0 };
  const stripped = items.map((item) => {
    if (item.kind === "user_input") {
      return {
        ...item,
        parts: sanitizePartsForTokenEstimate(item.parts, mediaTokenAcc),
      };
    }
    if (item.kind === "tool_settlement") {
      return {
        ...item,
        content: sanitizePartsForTokenEstimate(item.content, mediaTokenAcc),
      };
    }
    return item;
  });
  const textBytes = Buffer.byteLength(canonicalJsonStringify(stripped), "utf8");
  return Math.ceil(textBytes / 4) + mediaTokenAcc.total;
}

/**
 * Media-safe token estimate over a complete projected outbound model request (systemPrompt,
 * fullProjectedMessages, visible tools, inlineToolDeltas, toolChoice). Strips raw inline Base64
 * bytes and prices each media attachment with a bounded per-media token cost.
 */
export function estimateProjectedRequestTokens(input: {
  readonly systemPrompt?: string;
  readonly fullProjectedMessages: readonly ProjectedModelMessage[];
  readonly tools: readonly ProjectedToolDeclaration[];
  readonly inlineToolDeltas?: readonly InlineToolDelta[];
  readonly toolChoice?: "auto" | "none" | "any" | { readonly type: "tool"; readonly name: string };
}): number {
  const mediaTokenAcc = { total: 0 };
  const sanitizedMessages = input.fullProjectedMessages.map((msg) => ({
    role: msg.role,
    blocks: msg.blocks.map((block) => {
      if (block.type === "media") {
        mediaTokenAcc.total += estimateMediaTokens(block.media.byteLength);
        const { inlineDataBase64: _omitBase64, ...mediaMeta } = block.media;
        return { type: "media", modality: block.modality, media: mediaMeta };
      }
      if (block.type === "tool_result") {
        return {
          ...block,
          content: sanitizePartsForTokenEstimate(block.content, mediaTokenAcc),
        };
      }
      return block;
    }),
  }));
  const payload = canonicalJsonStringify({
    systemPrompt: input.systemPrompt ?? "",
    messages: sanitizedMessages,
    tools: input.tools,
    ...(input.inlineToolDeltas && input.inlineToolDeltas.length > 0
      ? { inlineToolDeltas: input.inlineToolDeltas }
      : {}),
    ...(input.toolChoice !== undefined ? { toolChoice: input.toolChoice } : {}),
  });
  const textBytes = Buffer.byteLength(payload, "utf8");
  const framingOverhead =
    16 +
    input.fullProjectedMessages.length * 4 +
    input.tools.length * 8 +
    (input.inlineToolDeltas?.length ?? 0) * 8;
  return Math.max(1, Math.ceil(textBytes / 4) + mediaTokenAcc.total + framingOverhead);
}

function findLatestCompaction(items: readonly CanonicalItem[]): CompactionCheckpointItem | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.kind === "compaction_checkpoint") return item;
  }
  return undefined;
}

export function sliceFromLatestAdoptedCompaction(
  items: readonly CanonicalItem[],
): readonly CanonicalItem[] {
  const checkpoint = findLatestCompaction(items);
  if (!checkpoint) return items;
  return [
    checkpoint,
    ...items.filter((i) => i.kind !== "compaction_checkpoint" && i.seq >= checkpoint.cutBeforeSeq),
  ];
}

function projectAssistantTurnBlocks(
  blocks: readonly AssistantBlock[],
  target: ModelTargetDescriptor,
  mapId: (rawId: string) => string,
): (TextPart | ReasoningBlock | ToolCallItem)[] {
  const outBlocks: (TextPart | ReasoningBlock | ToolCallItem)[] = [];
  for (const block of blocks) {
    if (block.type === "reasoning") {
      if (isSameReasoningOrigin(block.origin, target)) {
        outBlocks.push(block);
      }
    } else if (block.type === "text") {
      const sameOriginText =
        block.origin !== undefined && isSameReasoningOrigin(block.origin, target);
      outBlocks.push(
        sameOriginText
          ? block
          : {
              type: "text",
              text: block.text,
              ...(block.blockId ? { blockId: block.blockId } : {}),
            },
      );
    } else if (block.type === "tool_call") {
      outBlocks.push({
        ...block,
        providerCallId: mapId(block.providerCallId),
      });
    }
  }
  return outBlocks;
}

export function extractReasoningBlocks(blocks: readonly AssistantBlock[]): readonly ReasoningBlock[] {
  return blocks.filter((b): b is ReasoningBlock => b.type === "reasoning");
}
