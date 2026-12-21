import { randomUUID } from "node:crypto";
import {
  bindLeaseMeter,
  type AuthorityCallContext,
  type AuthorityError,
  type ControlCompletionPort,
  type ResourceReservationPort,
} from "@zhixing-ai/core/contracts";
import { collectModelCompletion, type LLMRole, type ThinkingConfig } from "@zhixing-ai/core/types";
import { meteredProviderCall } from "./session-services.js";

export interface ControlCompletionPortOptions {
  /** 未治理的原始角色通道——计量由本端口对调用方租约单点执行。 */
  readonly roles: { readonly main: LLMRole; readonly light: LLMRole };
  readonly thinking?: {
    readonly main?: ThinkingConfig;
    readonly light?: ThinkingConfig;
  };
  /** 租约计量面（reserveUsage / consume）——由组合根注入治理端口。 */
  readonly meter: Pick<ResourceReservationPort, "reserveUsage" | "consume">;
  /** 单次调用输出 token 上界（预占与请求同源口径，可按用途分别指定）。 */
  readonly defaultMaxOutputTokens:
    | number
    | {
        readonly main: number;
        readonly light: number;
      };
  /** 各用途模型的有效上下文窗口（用于按当前请求输入留出安全空间，避免 max_tokens 顶满总窗口）。 */
  readonly contextWindows?:
    | number
    | {
        readonly main: number;
        readonly light: number;
      };
}

/**
 * owner 设备控制补全端口的生产适配器：按角色档位路由到对应 LLM 通道，
 * 真实 provider 调用沿稳定 usageId 对调用方携带的租约做预占 / 消费——
 * 这是该调用唯一的计量链；租约的获取与 settle/release 归调用方
 * （control 终结行），本适配器不持有租约。
 */
export function createControlCompletionPort(
  options: ControlCompletionPortOptions,
): ControlCompletionPort {
  return {
    async complete(request) {
      const role = request.role === "light" ? options.roles.light : options.roles.main;
      const roleMaxOutputTokens =
        typeof options.defaultMaxOutputTokens === "number"
          ? options.defaultMaxOutputTokens
          : request.role === "light"
            ? options.defaultMaxOutputTokens.light
            : options.defaultMaxOutputTokens.main;
      const roleContextWindow =
        typeof options.contextWindows === "number"
          ? options.contextWindows
          : options.contextWindows
            ? request.role === "light"
              ? options.contextWindows.light
              : options.contextWindows.main
            : role.provider.models.find((item) => item.id === role.model)?.contextWindow;
      const ctx: AuthorityCallContext = {
        principal: { kind: "host", component: "control-completion" },
        requestId: `control-completion:${randomUUID()}`,
        deadlineAt: request.deadlineAt,
      };
      const metering = bindLeaseMeter(
        request.lease, request.lease.reservationId + ":control",
        (method, usage) => options.meter[method](request.lease, usage, ctx),
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const remaining = Date.parse(request.deadlineAt) - Date.now();
        if (!Number.isFinite(remaining) || remaining <= 0) throw new Error("Control completion deadline expired");
        const deadline = new AbortController();
        const signal = request.abort ? AbortSignal.any([request.abort, deadline.signal]) : deadline.signal;
        timer = setTimeout(() => deadline.abort(new Error("Control completion timed out")), Math.min(remaining, 2_147_483_647));
        const metered = meteredProviderCall({
          provider: role.provider,
          call: (providerRequest) => role.chat(providerRequest),
          meter: metering.meter,
          defaultMaxOutputTokens: roleMaxOutputTokens,
          ...(role.provider.protocol !== undefined
            ? { protocol: role.provider.protocol }
            : {}),
          ...(roleContextWindow !== undefined
            ? { contextWindow: roleContextWindow }
            : {}),
        });
        const tools = request.schemaToolName
          ? [
              {
                name: request.schemaToolName,
                description: request.schemaToolName,
                inputSchema: { type: "object" } as const,
              },
            ]
          : [];
        const response = await collectModelCompletion(abortSignal => metered({
          includeStreamMetadata: true,
          model: role.model,
          messages: request.messages,
          tools,
          maxTokens: roleMaxOutputTokens,
          thinking:
            request.role === "light"
              ? options.thinking?.light
              : options.thinking?.main,
          abortSignal,
        }), signal, request.schemaToolName);
        return { ok: true, ...response };
      } catch (error) {
        return {
          ok: false,
          error: toAuthorityError(error),
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

function toAuthorityError(error: unknown): AuthorityError {
  const message = error instanceof Error ? error.message : String(error);
  const transient =
    /rate.?limit|429|timeout|timed out|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|network|503|502/iu.test(
      message,
    );
  return {
    code: "unavailable-offline",
    message,
    retryable: transient,
  };
}
