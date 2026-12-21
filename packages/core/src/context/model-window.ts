import type { ITokenEstimator } from "./types.js";
import { computeContextTokens, type TokenAnchor } from "./token-accounting.js";
import { buildCompactSummaryPair } from "./system-meta.js";
import type { WindowCompact } from "./window/types.js";
import type { SegmentManager } from "./segment/segment-manager.js";
import type { SegmentLedger } from "./segment/coverage.js";
import type { IEventBus } from "../events/types.js";
import type { AgentEventMap } from "../types/agent-events.js";
import { getTotalInputTokens, type TokenUsage, type ChatRequest } from "../types/llm.js";
import type { Message } from "../types/messages.js";
import type { ToolSpec } from "../types/tools.js";
import { AppendOnlyTurnContextState } from "./prefix-projection.js";
import type { TurnContextInjector } from "./turn-context.js";
import { createSegmentLedger } from "./segment/coverage.js";

export type WindowChangeReason = "segment-transition";
export interface WindowLifecycle {
  onChange(reason: WindowChangeReason): Promise<void>;
}
export interface PreparedSendView {
  readonly systemPrompt: string;
  readonly tools: readonly ToolSpec[];
  readonly stateMessages: readonly Message[];
  readonly messagesForLLM: readonly Message[];
  readonly providerMessages: readonly Message[];
  readonly ephemeralTailText?: string | null;
  readonly prefixGeneration?: number;
  readonly ephemeralMessagesAfterAnchor?: (anchorBaselineMessageCount: number) => readonly Message[];
  readonly invalidatedPrefixBeforeIndex?: number;
}
export type PrepareSendView = (messages: readonly Message[]) => PreparedSendView;
export interface WindowPolicyInput {
  readonly messages: readonly Message[];
  readonly turnCount: number;

  readonly abortSignal: AbortSignal;
  readonly segmentManager?: SegmentManager;
  readonly prepareSendView: PrepareSendView;
  readonly conversationId?: string;
  readonly segmentLedger: SegmentLedger | undefined;
  readonly tokenEstimator?: ITokenEstimator;
  readonly eventBus?: IEventBus<AgentEventMap>;
  readonly anchor?: TokenAnchor;
  readonly windowLifecycle?: WindowLifecycle;
  readonly defer?: (apply: () => Promise<void>) => void;
}

function requireSegmentLedger(ledger?: SegmentLedger): SegmentLedger {
  if (!ledger) throw new Error("段切换缺少本次运行的压缩记录");
  return ledger;
}

/** Window changes invalidate the previous calibrated prefix, even when the number of messages is unchanged. */
export async function applyWindowPolicy(params: WindowPolicyInput) {
  let messages = params.messages;
  let windowChange: WindowChangeReason | undefined;
  let anchorInvalidated = false;
  let segmentLedger = params.segmentLedger;
  let compact: WindowCompact | undefined;
  if (params.segmentManager) {
    const sendView = params.prepareSendView(messages);
    const seg = await params.segmentManager.evaluate({
      messages,
      providerMessages: sendView.providerMessages,
      systemPrompt: sendView.systemPrompt,
      tools: sendView.tools,
      turnCount: params.turnCount,
      conversationId: params.conversationId,
      abortSignal: params.abortSignal,
      ledger: requireSegmentLedger(segmentLedger),
    }, params.defer);
    segmentLedger = seg.ledger;
    if (seg.modified && seg.newSegmentMessages) {
      messages = seg.newSegmentMessages;
      compact = seg.windowCompact;
      windowChange = "segment-transition";
      anchorInvalidated = true;
    }
  }
  const publish = async () => {
    if (windowChange) await params.windowLifecycle?.onChange(windowChange);
    if (params.turnCount > 0 && params.tokenEstimator && params.eventBus) {
      const sendView = params.prepareSendView(messages);
      const activeAnchor = anchorInvalidated ? undefined : params.anchor;
      const ephemeralMessagesAfterAnchor =
        activeAnchor && sendView.ephemeralMessagesAfterAnchor
          ? sendView.ephemeralMessagesAfterAnchor(activeAnchor.baselineMessageCount)
          : undefined;
      const totalTokens = computeContextTokens({
        estimator: params.tokenEstimator,
        systemPrompt: sendView.systemPrompt,
        stateMessages: messages,
        providerMessages: sendView.providerMessages,
        tools: sendView.tools,
        anchor: activeAnchor,
        prefixGeneration: sendView.prefixGeneration,
        ephemeralMessagesAfterAnchor,
      });
      await params.eventBus.emit("context:tokens_snapshot", {
        totalTokens,
        turnCount: params.turnCount,
      });
    }
  };
  if (windowChange && params.defer) params.defer(publish);
  else await publish();
  return { messages, anchorInvalidated, segmentLedger, ...(compact && { compact }) };
}

export interface ModelWindowOptions {
  readonly messages: readonly Message[];
  readonly tools: readonly ToolSpec[];
  readonly systemPrompt: () => string;
  readonly prefix?: () => readonly Message[];
  readonly injector?: TurnContextInjector;
  readonly prefixState?: AppendOnlyTurnContextState;
  readonly conversationId?: string;
  readonly abortSignal?: AbortSignal;
  readonly eventBus?: IEventBus<AgentEventMap>;
  readonly estimator?: ITokenEstimator;
  readonly segmentManager?: SegmentManager;
  readonly lifecycle?: WindowLifecycle;
}

/** A window owns projection and token accounting. It never schedules model or tool calls. */
export function createModelWindow(options: ModelWindowOptions) {
  const { injector, estimator, segmentManager, eventBus, messages } = options;
  const prefixState = options.prefixState ?? (injector && new AppendOnlyTurnContextState(messages));
  const signal = options.abortSignal ?? new AbortController().signal;
  const opening = createSegmentLedger(messages, Math.max(0, messages.length - 1));
  let anchor: TokenAnchor | undefined;
  let context: string | null = null;
  let measured: { request: ChatRequest; requestSize: number; tail?: string | null } | undefined;
  const view = (stateMessages: readonly Message[]): PreparedSendView => {
    const head = options.prefix?.() ?? [];
    const projection = prefixState?.project(stateMessages, context);
    const messagesForLLM = projection?.messagesForLLM ?? stateMessages;
    return {
      systemPrompt: options.systemPrompt(),
      stateMessages,
      messagesForLLM,
      tools: options.tools,
      providerMessages: head.length ? [...head, ...messagesForLLM] : messagesForLLM,
      ...(projection && {
        ephemeralTailText: projection.ephemeralTailText,
        prefixGeneration: prefixState?.generation,
        invalidatedPrefixBeforeIndex: projection.invalidatedPrefixBeforeIndex(head.length),
        ephemeralMessagesAfterAnchor: projection.ephemeralMessagesAfterAnchor,
      }),
    };
  };
  return {
    project(input: ChatRequest, summary?: string): ChatRequest {
      const state =
        summary === undefined
          ? input.messages
          : [...buildCompactSummaryPair(summary), ...input.messages.slice(1)];
      const { providerMessages, systemPrompt, invalidatedPrefixBeforeIndex, ephemeralTailText } = view(state);
      const request = {
        ...input,
        systemPrompt,
        messages: [...providerMessages],
        ...(invalidatedPrefixBeforeIndex !== undefined && { invalidatedPrefixBeforeIndex }),
      };
      // Only the last full view can receive usage. Policy previews and native
      // wire suffixes must not become calibration samples.
      measured = { request, requestSize: state.length, tail: ephemeralTailText };
      return request;
    },
    onResponse(usage?: TokenUsage) {
      if (!measured) return;
      const { request, requestSize, tail } = measured;
      measured = undefined;
      const tokens = usage ? getTotalInputTokens(usage) : 0;
      if (tokens > 0) {
        estimator?.calibrate(
          estimator.estimateMessages(request.messages) +
            estimator.estimateText(request.systemPrompt ?? "") +
            estimator.estimateTools(request.tools ?? []),
          tokens,
        );
        anchor = {
          totalInputTokens: tokens,
          baselineMessageCount: requestSize,
          prefixGeneration: prefixState?.generation,
        };
      }
      prefixState?.commitTurnContext(requestSize, tail ?? null);
    },
    async prepareWindow(state: readonly Message[], turnCount: number, prior?: WindowCompact, run?: AbortSignal) {
      const abortSignal = run ? AbortSignal.any([signal, run]) : signal;
      const actions: (() => Promise<void>)[] = [];
      // Count only pairs actually covered by the checkpoint adopted by the engine.
      const ledger: SegmentLedger = !prior
        ? opening
        : {
            head: prior.structuredSummary ? "context" : "note",
            headFresh: true,
            coveredPairs: prior.pairsCompacted,
            runStart: 2 + opening.runStart - (opening.head ? 2 : 0) - prior.pairsCompacted * 2,
          };
      context = (await injector?.capture()) ?? null;
      const updated = await applyWindowPolicy({
        messages: state,
        conversationId: options.conversationId,
        turnCount,
        abortSignal, defer: action => actions.push(action),
        segmentManager,
        eventBus,
        tokenEstimator: estimator,
        anchor,
        segmentLedger: ledger,
        prepareSendView: view,
        windowLifecycle: options.lifecycle,
      });
      if (!updated.compact) return;
      const kept = new Set(updated.messages.slice(2));
      const lastRemoved = state.findLastIndex((message) => !kept.has(message));
      if (lastRemoved < 0) return;
      return {
        compact: updated.compact, lastRemoved,
        async activate() {
          anchor = undefined;
          prefixState?.reset(updated.messages.length);
          for (const apply of actions) await apply();
        },
      };
    },
  };
}
