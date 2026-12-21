import { randomUUID } from "node:crypto";
import {
  bindLeaseMeter,
  createLeaseBudgetTracker,
  type AuthorityCallContext,
  type ImmediateRootResourceLease,
  type ImmediateRootWorkload,
  type ModelCallResourceMeter,
  type ReservationOrigin,
  type ResourceLease,
} from "@zhixing-ai/core/contracts";
import {
  copyProviderMetadata,
  type ChatRequest,
  type LLMProvider,
  type StreamEvent,
} from "@zhixing-ai/core";
import type { SessionRuntimeTextCallOptions } from "@zhixing-ai/owner-kernel/types";
import { meteredProviderCall } from "@zhixing-ai/orchestrator/runtime";
import { ModelResponse } from "@zhixing-ai/core/types";

/** control 类轻推理的治理端口窄面——由锚点 governor 履约（同进程消费，不经派发） */
export interface ControlLlmGovernor {
  acquireRoot(
    workload: ImmediateRootWorkload,
    budget: ResourceLease["budget"],
    origin: ReservationOrigin,
    ctx: AuthorityCallContext,
  ): Promise<ImmediateRootResourceLease>;
  reserveUsage(
    lease: ResourceLease,
    usage: { usageId: string; tokens?: number; calls?: number; costMinor?: number },
    ctx: AuthorityCallContext,
  ): Promise<void>;
  consume(
    lease: ResourceLease,
    usage: { usageId: string; tokens?: number; calls?: number; costMinor?: number },
    ctx: AuthorityCallContext,
  ): Promise<void>;
  settle(lease: ResourceLease, ctx: AuthorityCallContext): Promise<void>;
  release(lease: ResourceLease, ctx: AuthorityCallContext): Promise<void>;
  /** 结算并释放写在同一帧（需同时具备两项授权）；control 收尾用它，少一次耐久提交。 */
  settleAndRelease(lease: ResourceLease, ctx: AuthorityCallContext): Promise<void>;
}

export type GovernedTextCall = (
  prompt: string,
  role?: "main" | "light",
  opts?: SessionRuntimeTextCallOptions,
) => Promise<string>;

export interface GovernControlTextCallOptions {
  readonly governor: ControlLlmGovernor;
  /** 入口派生的 origin——entry 与 admissionClass 按冻结映射自洽 */
  readonly origin: ReservationOrigin;
  /** control work 身份前缀（如 "llm-complete" / "turn-maintenance"） */
  readonly workPrefix: string;
  /** 单次调用敞口上界；缺省单发一调用 + 保守 token 上界 */
  readonly budget?: ResourceLease["budget"];
  readonly deadlineMs?: number;
  readonly clock?: () => Date;
  readonly workIdFactory?: () => string;
}

const DEFAULT_CONTROL_BUDGET: ResourceLease["budget"] = {
  maxCalls: 1,
  maxTokens: 300_000,
};
const DEFAULT_DEADLINE_MS = 120_000;

export interface GovernedControlMetering {
  readonly meter: ModelCallResourceMeter;
  readonly nextCallIndex: () => number;
}

interface ControlWorkSession {
  readonly metering: GovernedControlMetering;
  readonly signal: AbortSignal;
  /** 收束会话：保守 consume 未收束预占 → 结算并释放（同一帧）；hadError 时终结失败不再抛（原错优先） */
  finalize(hadError: boolean): Promise<void>;
}

/** 开启一次 control 工作会话：acquireRoot 过公平准入并构造该租约的计量序列。 */
async function openControlWorkSession(
  options: GovernControlTextCallOptions, abort?: AbortSignal,
): Promise<ControlWorkSession> {
  const budget = options.budget ?? DEFAULT_CONTROL_BUDGET;
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
  if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) throw new Error("Control work deadline expired");
  const clock = options.clock ?? (() => new Date());
  const workIdFactory = options.workIdFactory ?? (() => randomUUID());

  const workId = `${options.workPrefix}:${workIdFactory()}`;
  const workload: ImmediateRootWorkload = {
    kind: "control",
    id: workId,
    attempt: 1,
  };
  const ctx: AuthorityCallContext = {
    principal: { kind: "host", component: "control-llm" },
    requestId: `control-llm:${workId}`,
    deadlineAt: new Date(clock().getTime() + deadlineMs).toISOString(),
  };
  abort?.throwIfAborted();
  const deadline = new AbortController();
  const signal = abort ? AbortSignal.any([abort, deadline.signal]) : deadline.signal;
  const timer = setTimeout(() => deadline.abort(new Error("Control work timed out")), Math.min(deadlineMs, 2_147_483_647));
  try {
    const lease = await ModelResponse.charge(signal,
      () => options.governor.acquireRoot(workload, budget, options.origin, ctx),
      late => options.governor.settleAndRelease(late, ctx));
    const tracker = createLeaseBudgetTracker(lease.budget);
    const { meter, nextCallIndex } = bindLeaseMeter(lease, lease.reservationId + ":model",
      (method, usage) => options.governor[method](lease, usage, ctx), tracker);
    // The owner must drain a late grant and its withdrawal before release.
    // A pending receipt is not permission to resubmit the same bill.
    const pending = new Set<Promise<unknown>>();
    const track = <T>(work: Promise<T>) => {
      pending.add(work);
      const done = () => pending.delete(work);
      void work.then(done, done);
      return work;
    };
    return {
      signal,
      metering: { nextCallIndex, meter: {
        budgetSnapshot: meter.budgetSnapshot,
        reserve: input => track(meter.reserve(input)),
        consume: input => track(meter.consume(input)),
      } },
      async finalize(hadError: boolean): Promise<void> {
        try {
          await ModelResponse.charge(signal, async () => {
            while (pending.size) await Promise.allSettled(pending);
            for (const [usageId, tokens, modelUsage] of tracker.pendingReservations())
              await meter.consume({ usageId, tokens, modelUsage });
            await options.governor.settleAndRelease(lease, ctx);
          });
        } catch (settlementError) {
          if (!hadError) throw settlementError;
        } finally { clearTimeout(timer); }
      },
    };
  } catch (error) {
    clearTimeout(timer);
    throw error;
  }
}

/**
 * control 类外调的统一治理骨架：acquireRoot 过公平准入 → 在计量序列内执行调用
 * （外调前耐久预占、响应后按实际用量消费）→ 调用结果未知时按预占上限保守收束 →
 * finally 内结算并释放（同一帧）——与资源治理规格的 control 终结行一致。
 */
export async function governControlWork<T>(
  options: GovernControlTextCallOptions,
  work: (metering: GovernedControlMetering, signal: AbortSignal) => Promise<T>,
  abort?: AbortSignal,
): Promise<T> {
  const session = await openControlWorkSession(options, abort);
  let hadError = false;
  try {
    return await work(session.metering, session.signal);
  } catch (error) {
    hadError = true;
    throw error;
  } finally {
    await session.finalize(hadError);
  }
}

export function governManualCompact(governor: ControlLlmGovernor) {
  return <T>(work: (metering: GovernedControlMetering) => Promise<T>) => governControlWork({
    governor,
    origin: { admissionClass: "interactive", entry: "conversation-input" },
    workPrefix: "manual-compact",
    budget: { ...DEFAULT_CONTROL_BUDGET, maxCalls: 4 },
  }, work);
}

/**
 * 把裸单发文本调用包成受治理的 control 工作——governControlWork 的文本特化，
 * metering 经调用选项传入底层计量通道。
 */
export function governControlTextCall(
  options: GovernControlTextCallOptions,
  callText: GovernedTextCall,
): GovernedTextCall {
  return (prompt, role, opts) =>
    governControlWork(options, (metering, abortSignal) =>
      callText(prompt, role, { ...opts, abortSignal, modelCallMetering: metering }), opts?.abortSignal);
}

/**
 * 把裸 LLM provider 包成逐调用受治理的 provider：每次 `chat` 都是一个独立
 * control 工作（acquireRoot → 流式预占/消费 → settle/release），供 advancement
 * 等以 provider 形态消费 LLM 的生产装配单点接入治理。真流式透传——generator
 * 的 finally 承接终结，提前中断（return/throw）同样收束。
 */
export function governControlProvider(
  options: GovernControlTextCallOptions & {
    readonly defaultMaxOutputTokens: number;
    readonly contextWindow?: number;
  },
  provider: LLMProvider,
): LLMProvider {
  return {
    id: provider.id,
    ...copyProviderMetadata(provider),
    models: provider.models,
    chat(request: ChatRequest): AsyncGenerator<StreamEvent, void, undefined> {
      async function* governed(): AsyncGenerator<StreamEvent, void, undefined> {
        const session = await openControlWorkSession(options, request.abortSignal);
        let hadError = false;
        const effectiveContextWindow =
          options.contextWindow ??
          provider.models.find((item) => item.id === request.model)?.contextWindow;
        try {
          const metered = meteredProviderCall({
            provider,
            call: (providerRequest) => provider.chat(providerRequest),
            meter: session.metering.meter,
            nextCallIndex: session.metering.nextCallIndex,
            defaultMaxOutputTokens: options.defaultMaxOutputTokens,
            ...(provider.protocol !== undefined
              ? { protocol: provider.protocol }
              : {}),
            ...(effectiveContextWindow !== undefined
              ? { contextWindow: effectiveContextWindow }
              : {}),
          });
          yield* metered({ ...request, abortSignal: session.signal });
        } catch (error) {
          hadError = true;
          throw error;
        } finally {
          await session.finalize(hadError);
        }
      }
      return governed();
    },
    ...(provider.countTokens
      ? {
          countTokens: (messages, model) => provider.countTokens!(messages, model),
        }
      : {}),
  };
}
