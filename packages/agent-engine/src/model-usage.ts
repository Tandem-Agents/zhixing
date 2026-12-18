export interface NormalizedTokenUsage {
  /** Authoritative total input tokens (uncached + cacheRead + cacheWrite). */
  readonly totalInputTokens: number;
  /** Non-cached input tokens (totalInputTokens - cacheReadTokens - cacheWriteTokens). */
  readonly uncachedInputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  /** Includes reasoning tokens. Missing breakdown is distinct from an explicit zero. */
  readonly outputTokens: number;
  readonly reasoningTokens?: number;
  /** Excess of a reported total over all identified input and output. Never a settled split. */
  readonly unattributedTokens?: number;
  /** Authoritative micro-dollar cost when pricing is known and verified. */
  readonly costMicros?: number;
  readonly authoritative: boolean;
}

/** A commitment includes every observed token, even if it cannot be priced exactly. */
export function getTotalTokens(usage: Pick<NormalizedTokenUsage, "outputTokens" | "unattributedTokens"> &
  ({ readonly totalInputTokens: number } | { readonly totalInputTokens?: number; readonly inputTokens: number })) {
  const input = "inputTokens" in usage ? usage.totalInputTokens ?? usage.inputTokens : usage.totalInputTokens;
  return input + usage.outputTokens + (usage.unattributedTokens ?? 0);
}

export function emptyNormalizedUsage(): NormalizedTokenUsage {
  return {
    totalInputTokens: 0,
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    authoritative: true,
  };
}

const count = (n?: number): n is number => n !== undefined && Number.isSafeInteger(n) && n >= 0;
const known = (n?: number) => count(n) ? n : 0;

/** Keep all verifiable amounts even if the purported bill cannot be accepted. */
export function checkedAttemptUsage(raw: NormalizedTokenUsage, simultaneous?: NormalizedTokenUsage): NormalizedTokenUsage {
  if (simultaneous) return reconcile(checkedAttemptUsage(raw), checkedAttemptUsage(simultaneous));
  const { totalInputTokens, uncachedInputTokens, cacheReadTokens, cacheWriteTokens,
    outputTokens, reasoningTokens, costMicros } = raw;
  const split = known(uncachedInputTokens) + known(cacheReadTokens) + known(cacheWriteTokens);
  const validInputs = [totalInputTokens, uncachedInputTokens, cacheReadTokens, cacheWriteTokens].every(count) &&
    split === totalInputTokens;
  const validReasoning = reasoningTokens === undefined || (count(reasoningTokens) && reasoningTokens <= outputTokens);
  return {
    totalInputTokens: Math.max(known(totalInputTokens), split),
    uncachedInputTokens: known(uncachedInputTokens),
    cacheReadTokens: known(cacheReadTokens),
    cacheWriteTokens: known(cacheWriteTokens),
    outputTokens: Math.max(known(outputTokens), known(reasoningTokens)),
    ...(known(raw.unattributedTokens) && { unattributedTokens: raw.unattributedTokens }),
    ...(count(reasoningTokens) && validReasoning ? { reasoningTokens } : {}),
    ...(count(costMicros) ? { costMicros } : {}),
    authoritative: raw.authoritative === true && (raw.unattributedTokens === undefined || raw.unattributedTokens === 0) &&
      validInputs && count(outputTokens) && validReasoning &&
      (costMicros === undefined || count(costMicros)),
  };
}

/** Simultaneous reports must agree. On conflict only the upper envelope
 * survives. A disputed split cannot earn a discount. */
function reconcile(prior: NormalizedTokenUsage, next: NormalizedTokenUsage): NormalizedTokenUsage {
  const sameInput = prior.totalInputTokens === next.totalInputTokens &&
    prior.uncachedInputTokens === next.uncachedInputTokens && prior.cacheReadTokens === next.cacheReadTokens &&
    prior.cacheWriteTokens === next.cacheWriteTokens;
  const sameOutput = prior.outputTokens === next.outputTokens && prior.reasoningTokens === next.reasoningTokens;
  if (sameInput && sameOutput && prior.unattributedTokens === next.unattributedTokens &&
      prior.costMicros === next.costMicros && prior.authoritative === next.authoritative) return prior;
  // Another snapshot may identify part of an earlier total. Only its remaining
  // excess is unclassified. Replaying that total must never add a second charge.
  const input = Math.max(prior.totalInputTokens, next.totalInputTokens);
  const output = Math.max(prior.outputTokens, next.outputTokens);
  const excess = Math.max(getTotalTokens(prior), getTotalTokens(next)) - input - output;
  return {
    totalInputTokens: input,
    uncachedInputTokens: sameInput ? next.uncachedInputTokens : 0,
    cacheReadTokens: sameInput ? next.cacheReadTokens : 0,
    cacheWriteTokens: sameInput ? next.cacheWriteTokens : 0,
    outputTokens: output,
    ...(excess > 0 && { unattributedTokens: excess }),
    ...(sameOutput && next.reasoningTokens !== undefined ? { reasoningTokens: next.reasoningTokens } : {}),
    ...(prior.costMicros !== undefined || next.costMicros !== undefined
      ? { costMicros: Math.max(prior.costMicros ?? 0, next.costMicros ?? 0) } : {}),
    authoritative: false,
  };
}

/**
 * One physical attempt. Progress supplies lower bounds, a terminal bill can
 * identify an earlier total or fill a missing split. Keep the component
 * bounds independently of the public reading, which omits disputed splits.
 */
export class AttemptUsage {
  private cacheRead = 0;
  private cacheWrite = 0;
  private reasoning = 0;
  private closed = false;
  private current?: NormalizedTokenUsage;

  get reading() { return this.current; }

  observe(raw: NormalizedTokenUsage, final: boolean) {
    const prior = this.current;
    const next = checkedAttemptUsage(final ? raw : { ...raw, authoritative: false });
    this.cacheRead = Math.max(this.cacheRead, next.cacheReadTokens);
    this.cacheWrite = Math.max(this.cacheWrite, next.cacheWriteTokens);
    this.reasoning = Math.max(this.reasoning, known(raw.reasoningTokens));
    const covers = !this.closed && next.cacheReadTokens >= this.cacheRead &&
      next.cacheWriteTokens >= this.cacheWrite && (next.reasoningTokens ?? 0) >= this.reasoning &&
      (!prior || (next.totalInputTokens >= prior.totalInputTokens && next.outputTokens >= prior.outputTokens &&
        (next.costMicros ?? 0) >= (prior.costMicros ?? 0) && getTotalTokens(next) >= getTotalTokens(prior)));
    this.closed ||= final;
    this.current = !prior || covers ? next : reconcile(prior, next);
    return this.current;
  }
}

export function addNormalizedUsage(
  a: NormalizedTokenUsage,
  b: NormalizedTokenUsage,
): NormalizedTokenUsage {
  const costKnown = (u: NormalizedTokenUsage) => u.costMicros !== undefined ||
    (u.authoritative && u.totalInputTokens === 0 && u.outputTokens === 0);
  const reasoningKnown = (u: NormalizedTokenUsage) => u.reasoningTokens !== undefined || u.outputTokens === 0;
  const costMicros = (a.costMicros !== undefined || b.costMicros !== undefined) && costKnown(a) && costKnown(b)
    ? (a.costMicros ?? 0) + (b.costMicros ?? 0) : undefined;
  const reasoningTokens = (a.reasoningTokens !== undefined || b.reasoningTokens !== undefined) &&
    reasoningKnown(a) && reasoningKnown(b) ? (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0) : undefined;
  return {
    totalInputTokens: a.totalInputTokens + b.totalInputTokens,
    uncachedInputTokens: a.uncachedInputTokens + b.uncachedInputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    ...(a.unattributedTokens || b.unattributedTokens
      ? { unattributedTokens: (a.unattributedTokens ?? 0) + (b.unattributedTokens ?? 0) } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(costMicros !== undefined ? { costMicros } : {}),
    authoritative: a.authoritative && b.authoritative,
  };
}
