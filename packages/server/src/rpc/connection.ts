/**
 * RpcConnection — 单条 WebSocket 连接的 RPC 抽象
 *
 * 职责：
 * - 管理一条连接的认证状态、生命周期
 * - 提供 send/notify 方法发送消息
 * - 不处理消息分发逻辑（由 dispatcher 处理）
 *
 * 设计要点：
 * - authenticated 是连接级状态（多连接互不影响）
 * - send/notify 在连接已关闭时静默丢弃（防止 race condition）
 * - 每个连接有唯一 id，便于日志和 sessions 绑定
 */

import type { WebSocket } from "ws";
import type { SessionPresentationProfile } from '@zhixing-ai/rpc/session-wire';
import { SessionPresentationState } from '@zhixing-ai/rpc/connection';
import {
  encodeError,
  encodeNotification,
  encodeSuccess,
  type JsonRpcError,
} from "./protocol.js";

let nextConnectionId = 0;

export interface RpcConnection {
  /** 连接唯一 id（自增） */
  readonly id: number;
  /** 是否已通过 auth */
  authenticated: boolean;
  /**
   * 连接来源是否 loopback——接入面信任级的判定要素之一:
   * trusted = authenticated(持 home 凭证)+ loopback(本机接入面)。
   * 可信面可提交完整确认决策(含持久授权);远程面维持受限白名单。
   */
  readonly loopback: boolean;
  /** 客户端自报的元信息（auth 后填充） */
  clientInfo?: { id?: string; version?: string };
  /** Stable first-party surface identity established by auth. */
  surfacePrincipal?: string;
  /** Monotonic connection generation for the stable surface identity. */
  surfaceGeneration?: number;
  /** Only the receiving Mesh service can attest a live relayed connection. */
  isCurrentRelay?(): boolean;
  /** 发送 RPC 成功响应 */
  sendSuccess(id: string | number | null, result: unknown): void;
  /** 发送 RPC 错误响应 */
  sendError(id: string | number | null, error: JsonRpcError): void;
  /** 发送服务端 → 客户端单向通知 */
  notify(method: string, params?: unknown): void;
  /** 可观测的通知入队；连接不可写时返回 false，供零跳失投影触发重同步。 */
  tryNotify?(method: string, params?: unknown): boolean;
  /** 主动关闭连接 */
  close(code?: number, reason?: string): void;
  /** 是否已关闭 */
  readonly closed: boolean;
  /** Actual socket state, without sending a probe; implemented by the real connection. */
  readonly writable?: boolean;
  presentationProfile?(conversationId: string): SessionPresentationProfile;
  presentationSince?(conversationId: string): number;
  observationRevision?(conversationId: string): number;
  setPresentationProfile?(conversationId: string, profile: SessionPresentationProfile): boolean;
  dropPresentationProfile?(conversationId: string): void;
  /** 注册关闭回调。返回取消注册的函数。 */
  onClose(callback: () => void): () => void;
}

/** loopback 地址判定——IPv4 127.0.0.0/8、IPv6 ::1 及其 IPv4 映射形态 */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const normalized = address.startsWith("::ffff:")
    ? address.slice("::ffff:".length)
    : address;
  return normalized === "::1" || normalized.startsWith("127.");
}

export function createRpcConnection(
  socket: WebSocket,
  opts?: { loopback?: boolean; onNotify?: () => void },
): RpcConnection {
  const id = ++nextConnectionId;
  const loopback = opts?.loopback ?? false;
  let closed = false;
  const closeListeners = new Set<() => void>();
  const profiles = new SessionPresentationState(() => closed);

  socket.on("close", () => {
    closed = true;
    profiles.clear();
    for (const cb of closeListeners) cb();
    closeListeners.clear();
  });

  const safeSend = (text: string): boolean => {
    if (closed) return false;
    if (socket.readyState !== socket.OPEN) return false;
    try {
      socket.send(text);
      return true;
    } catch {
      // 发送失败不向上抛——网络异常视为连接已断
      return false;
    }
  };

  return {
    id,
    authenticated: false,
    loopback,
    presentationProfile(conversationId) { return profiles.presentationProfile(conversationId); },
    presentationSince(conversationId) { return profiles.presentationSince(conversationId); },
    observationRevision(conversationId) { return profiles.observationRevision(conversationId); },
    setPresentationProfile(conversationId, profile) { return profiles.setPresentationProfile(conversationId, profile); },
    dropPresentationProfile(conversationId) { profiles.dropPresentationProfile(conversationId); },
    sendSuccess(messageId, result) {
      safeSend(encodeSuccess(messageId, result));
    },
    sendError(messageId, error) {
      safeSend(encodeError(messageId, error));
    },
    notify(method, params) {
      if (safeSend(encodeNotification(method, params))) opts?.onNotify?.();
    },
    tryNotify(method, params) {
      const sent = safeSend(encodeNotification(method, params));
      if (sent) opts?.onNotify?.();
      return sent;
    },
    close(code, reason) {
      if (closed) return;
      try {
        socket.close(code, reason);
      } catch {
        // ignore
      }
    },
    get closed() {
      return closed;
    },
    get writable() { return !closed && socket.readyState === socket.OPEN; },
    onClose(callback) {
      if (closed) {
        callback();
        return () => {};
      }
      closeListeners.add(callback);
      return () => { closeListeners.delete(callback); };
    },
  };
}
