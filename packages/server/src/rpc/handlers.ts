/**
 * RPC 方法分发器
 *
 * 职责：
 * - 注册和查找 RPC 方法处理器
 * - 检查认证：除 `auth` 和 `health` 外，所有方法要求 connection.authenticated === true
 * - 包装错误：处理器抛出异常 → 自动转为 INTERNAL_ERROR / 自定义 RPC 错误
 *
 * 设计要点：
 * - HandlerContext 包含连接 + 服务上下文，处理器可以 notify 推送事件
 * - RpcAppError 让处理器声明语义化错误码（如 NOT_FOUND）而不必抛 string
 * - dispatcher 自身无状态，可重用于多个连接
 */

import { failureDiagnostic, runWithLogAttribution } from "@zhixing-ai/core/logging";
import type { RpcConnection } from "./connection.js";
import type { ServerContext } from "../context.js";
import { RPC_ERROR_CODES, type JsonRpcError } from "./protocol.js";

export interface HandlerContext {
  /** 当前连接 */
  connection: RpcConnection;
  /** 服务上下文 */
  server: ServerContext;
}

export type RpcHandler = (
  params: unknown,
  ctx: HandlerContext,
) => Promise<unknown> | unknown;

export interface MethodEntry {
  /** 方法名（如 "auth"、"session.send"） */
  name: string;
  /** 是否需要认证（默认 true） */
  requiresAuth?: boolean;
  /** Require the same authenticated, loopback first-party binding through the reply. */
  requiresCurrentSurface?: boolean;
  /** 处理器实现 */
  handler: RpcHandler;
}

export type MethodDescriptor = Readonly<
  Pick<MethodEntry, "name" | "requiresAuth">
>;

/**
 * 应用层 RPC 错误。处理器抛出此错误会被转为对应的 JSON-RPC 错误响应。
 */
export class RpcAppError extends Error {
  constructor(
    public code: number,
    message: string,
    public data?: unknown,
  ) {
    super(message);
    this.name = "RpcAppError";
  }
}

/** 便捷构造函数 */
export const RpcErrors = {
  unauthorized(message = "Unauthorized") {
    return new RpcAppError(RPC_ERROR_CODES.UNAUTHORIZED, message);
  },
  notFound(message: string) {
    return new RpcAppError(RPC_ERROR_CODES.NOT_FOUND, message);
  },
  invalidParams(message: string) {
    return new RpcAppError(RPC_ERROR_CODES.INVALID_PARAMS, message);
  },
  busy(message: string) {
    return new RpcAppError(RPC_ERROR_CODES.BUSY, message);
  },
  internal(message = "Internal error") {
    return new RpcAppError(RPC_ERROR_CODES.INTERNAL_ERROR, message);
  },
};

export class HandlerRegistry {
  private readonly entries = new Map<string, MethodEntry>();

  register(entry: MethodEntry): void {
    this.entries.set(entry.name, entry);
  }

  registerAll(entries: MethodEntry[]): void {
    for (const e of entries) this.register(e);
  }

  get(name: string): MethodEntry | undefined {
    return this.entries.get(name);
  }

  /** 返回不含处理器引用的注册目录，供诊断与协议基线采集使用。 */
  list(): readonly MethodDescriptor[] {
    return [...this.entries.values()]
      .sort((left, right) => left.name.localeCompare(right.name))
      .map(({ name, requiresAuth }) => Object.freeze({ name, requiresAuth }));
  }

  /**
   * 分发一次 RPC 请求，返回结果或抛出 RpcAppError。
   * 路由层根据返回/异常生成响应消息。
   */
  async dispatch(method: string, params: unknown, ctx: HandlerContext): Promise<unknown> {
    return this.#invoke(method, params, ctx, true);
  }

  /** Dispatches the registered method without re-entering an ingress router. */
  async dispatchCanonical(method: string, params: unknown, ctx: HandlerContext): Promise<unknown> {
    return this.#invoke(method, params, ctx, false);
  }

  async #invoke(method: string, params: unknown, ctx: HandlerContext, ingress: boolean) {
    const entry = this.entries.get(method);
    if (!entry) {
      throw new RpcAppError(
        RPC_ERROR_CODES.METHOD_NOT_FOUND,
        `Method not found: ${method}`,
      );
    }

    const requiresAuth = entry.requiresAuth ?? true;

    const {connection} = ctx;
    const {surfacePrincipal, surfaceGeneration} = connection;
    const requireCurrent = () => {
      if (requiresAuth && !connection.authenticated)
        throw RpcErrors.unauthorized(`Method requires authentication: ${method}`);
      if (!entry.requiresCurrentSurface) return;
      const binding = !connection.isCurrentRelay && surfacePrincipal && ctx.server.rpcSurfaces?.current(surfacePrincipal);
      const current = connection.isCurrentRelay
        ? !ingress && connection.isCurrentRelay()
        : binding && binding.connection === connection && binding.generation === surfaceGeneration;
      if (!current || !connection.authenticated || connection.closed || !connection.loopback ||
          !surfacePrincipal || !surfaceGeneration || connection.surfacePrincipal !== surfacePrincipal ||
          connection.surfaceGeneration !== surfaceGeneration)
        throw RpcErrors.unauthorized("第一方连接已失效或不允许读取");
    };
    const canonical = async () => {
      requireCurrent();
      return entry.handler(params, ctx);
    };
    const result = ingress ? await runWithLogAttribution(`rpc:${method}`, async () => {
      requireCurrent();
      const routed = await ctx.server.conversationRpc?.dispatch({
        method, params, connection, dispatchCanonical: canonical,
      });
      return routed?.handled ? routed.result : canonical();
    }) : await canonical();
    if (entry.requiresCurrentSurface) requireCurrent();
    return result;
  }
}

/**
 * 把任意异常转为 JsonRpcError。
 * - RpcAppError → 直接使用其 code/message
 * - 其他异常 → INTERNAL_ERROR，仅附有限、已过滤的诊断证据
 */
export function toJsonRpcError(err: unknown): JsonRpcError {
  if (err instanceof RpcAppError) {
    return { code: err.code, message: err.message, data: err.data };
  }
  return {
    code: RPC_ERROR_CODES.INTERNAL_ERROR,
    message: "Internal error",
    data: { diagnostic: failureDiagnostic(err) },
  };
}
