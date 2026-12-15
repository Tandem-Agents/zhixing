import { assertLocalConversationIdForDevice, isLocalConversationId } from "@zhixing-ai/core/conversation";
import { canonicalize } from "@zhixing-ai/core/protocol";
import { SessionPresentationState } from '@zhixing-ai/rpc/connection';
import type { SessionPresentationProfile } from '@zhixing-ai/rpc/session-wire';
import { MeshProtocolError, type MeshServiceClient } from "@zhixing-ai/mesh";
import type {
  MeshServiceHandler,
  MeshServiceRegistry,
} from "@zhixing-ai/mesh/service-registry";
import {
  captureCurrentAnchorRelayMethods,
  parseToolOutputRequest,
  readSessionToolOutput,
  RPC_ERROR_CODES,
  RpcAppError,
  RpcErrors,
  toJsonRpcError,
  type CanonicalFirstPartyConversationSurface,
  type FirstPartyConversationRpcRouter,
  type RpcConnection,
} from "@zhixing-ai/server";
import { fulfillConnectionLifetimeObligation } from "./connection-lifetime-obligation.js";

export const FIRST_PARTY_CONVERSATION_MESH_SERVICE = "conversation.first-party";

export const CURRENT_ANCHOR_RELAY_METHODS = Object.freeze(
  captureCurrentAnchorRelayMethods(),
);
const METHODS = new Set(CURRENT_ANCHOR_RELAY_METHODS);
// Keep each service payload within the production MeshRequestChannel default.
// A finite burst may span replies; notifications leave the queue only after encoding.
const RELAY_RESPONSE_BYTES = 1024 * 1024;
const RELAY_QUEUE_BYTES = 4 * RELAY_RESPONSE_BYTES;
const REPLY_PREFIX = Buffer.from('{"notifications":[');

export function isCurrentAnchorRelayMethod(method: string): boolean {
  return METHODS.has(method);
}

interface SurfaceIdentity {
  readonly deviceId: string;
  readonly surfacePrincipal: string;
  readonly connectionId: string;
  readonly generation: number;
  readonly loopback: boolean;
  readonly client?: { readonly id?: string; readonly version?: string };
}

type Command =
  | { readonly v: 1; readonly op: "dispatch"; readonly surface: SurfaceIdentity; readonly method: string; readonly params: unknown }
  | { readonly v: 1; readonly op: "poll"; readonly surface: SurfaceIdentity }
  | { readonly v: 1; readonly op: "close"; readonly surface: SurfaceIdentity };

type Notification = { readonly method: string; readonly params: unknown };
type Result =
  | { readonly v: 1; readonly ok: true; readonly result?: unknown; readonly notifications: readonly Notification[] }
  | { readonly v: 1; readonly ok: false; readonly error: { readonly code: number; readonly message: string; readonly data?: unknown } };

/** Finite authenticated relay; it never exposes arbitrary host RPC. */
export class FirstPartyConversationMeshTarget {
  readonly #relays = new Map<string, RelayConnection>();
  readonly #currentByPrincipal = new Map<string, RelayConnection>();
  readonly #surface: CanonicalFirstPartyConversationSurface;
  readonly #isReady: (() => boolean) | undefined;
  #closed = false;

  constructor(input: {
    readonly surface: CanonicalFirstPartyConversationSurface;
    readonly isReady?: () => boolean;
  }) {
    if (!input?.surface || typeof input.surface.dispatch !== "function") {
      throw new TypeError("First-party conversation surface is required");
    }
    this.#surface = Object.freeze({
      dispatch: input.surface.dispatch.bind(input.surface),
    });
    this.#isReady = input.isReady;
  }

  async handle(
    payload: Uint8Array,
    connection: Parameters<MeshServiceHandler>[1],
    signal: AbortSignal,
  ): Promise<Uint8Array> {
    try {
      if (this.#closed) throw RpcErrors.busy('First-party conversation surface is closed');
      const command = validateCommand(decode(payload), connection.peer.deviceId);
      if (this.#isReady?.() === false) {
        throw RpcErrors.busy(
          "The current duty device is completing durable migration recovery",
        );
      }
      if (command.op === "close") {
        const relay = this.#relays.get(surfaceKey(command.surface));
        if (!relay) return encode({ v: 1, ok: true, notifications: [] });
        relay.close();
        this.#relays.delete(relay.key);
        if (this.#currentByPrincipal.get(relay.principalKey) === relay) {
          this.#currentByPrincipal.delete(relay.principalKey);
        }
        return encode({ v: 1, ok: true, notifications: [] });
      }
      const relay = this.#relay(command.surface);
      if (command.op === "poll") {
        return await relay.poll(signal);
      }
      if (!METHODS.has(command.method)) throw new TypeError("First-party conversation method is not allowed");
      const result = await relay.serial(() => this.#surface.dispatch({
        method: command.method,
        params: command.params,
        connection: relay,
      }));
      return relay.reply(result);
    } catch (error) {
      const rpc = toJsonRpcError(error);
      const response = encode({
        v: 1,
        ok: false,
        error: {
          code: rpc.code,
          message: rpc.message,
          ...(rpc.data !== undefined ? { data: rpc.data } : {}),
        },
      });
      return response.byteLength <= RELAY_RESPONSE_BYTES ? response : encode({
        v: 1, ok: false, error: { code: RPC_ERROR_CODES.INTERNAL_ERROR, message: 'First-party conversation error exceeds the relay response capacity' },
      });
    }
  }

  close(): void {
    this.#closed = true;
    for (const relay of this.#relays.values()) relay.close();
    this.#relays.clear();
    this.#currentByPrincipal.clear();
  }

  #relay(identity: SurfaceIdentity): RelayConnection {
    const key = surfaceKey(identity);
    const existing = this.#relays.get(key);
    if (existing) return existing;
    const relay = new RelayConnection(identity, link => this.#currentByPrincipal.get(link.principalKey) === link);
    const principalKey = `${identity.deviceId}:${identity.surfacePrincipal}`;
    const prior = this.#currentByPrincipal.get(principalKey);
    if (prior && identity.generation < prior.surfaceGeneration) {
      throw new TypeError("First-party conversation surface generation is stale");
    }
    if (prior) {
      prior.close();
      this.#relays.delete(prior.key);
    }
    this.#relays.set(key, relay);
    this.#currentByPrincipal.set(principalKey, relay);
    return relay;
  }
}

export function registerFirstPartyConversationMeshService(
  registry: MeshServiceRegistry,
  target: FirstPartyConversationMeshTarget,
  authorizePeer: (deviceId: string) => boolean,
): () => void {
  return registry.register(FIRST_PARTY_CONVERSATION_MESH_SERVICE, {
    access: "write",
    availability: "negotiated-version",
    authorize: (connection) => authorizePeer(connection.peer.deviceId),
    handler: (payload, connection, signal) => target.handle(payload, connection, signal),
  });
}

/**
 * Owns one fully constructed first-party surface and its Mesh registration.
 * The target cannot become reachable before its required surface exists.
 */
export class FirstPartyConversationMeshSurfaceLifecycle {
  readonly #target: FirstPartyConversationMeshTarget;
  readonly #unregister: () => void;
  #closed = false;

  constructor(input: {
    readonly registry: MeshServiceRegistry;
    readonly surface: CanonicalFirstPartyConversationSurface;
    readonly isReady?: () => boolean;
    readonly authorizePeer: (deviceId: string) => boolean;
  }) {
    this.#target = new FirstPartyConversationMeshTarget({
      surface: input.surface,
      ...(input.isReady ? { isReady: input.isReady } : {}),
    });
    this.#unregister = registerFirstPartyConversationMeshService(
      input.registry,
      this.#target,
      input.authorizePeer,
    );
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#unregister();
    this.#target.close();
  }
}

export interface FirstPartyIngressConnection {
  readonly id: number;
  readonly closed: boolean;
  readonly authenticated: boolean;
  readonly loopback: boolean;
  readonly clientInfo?: { readonly id?: string; readonly version?: string };
  readonly surfacePrincipal?: string;
  readonly surfaceGeneration?: number;
  presentationProfile?(conversationId: string): SessionPresentationProfile;
  presentationSince?(conversationId: string): number;
  observationRevision?(conversationId: string): number;
  setPresentationProfile?(conversationId: string, profile: SessionPresentationProfile): boolean;
  dropPresentationProfile?(conversationId: string): void;
  notify(method: string, params: unknown): void;
  onClose(handler: () => void): () => void;
}

type LocalReader = Pick<import("./local-conversation-owner.js").LocalConversationOwnerPort, "currentAuthority" | "readToolOutput">;

function fromThisDevice(conversationId: string, deviceId: string): boolean {
  if (!isLocalConversationId(conversationId)) return false;
  try {
    assertLocalConversationIdForDevice(conversationId,deviceId);
    return true;
  } catch { return false; }
}

/** Routes the finite first-party authority surface to the current duty device. */
export class CurrentAnchorFirstPartyRpcRouter
  implements FirstPartyConversationRpcRouter
{
  readonly #remote = new Map<string, FirstPartyConversationMeshClient>();

  constructor(private readonly input: {
    readonly deviceId: string;
    readonly localOwner?: LocalReader;
    readonly currentAnchorDeviceId: () => string;
    readonly currentOwnerReady?: () => boolean;
    readonly remoteFor: (deviceId: string) => FirstPartyConversationMeshClient;
  }) {}

  async dispatch(input: {
    readonly method: string;
    readonly params: unknown;
    readonly connection: FirstPartyIngressConnection;
  }): Promise<
    | { readonly handled: false }
    | { readonly handled: true; readonly result: unknown }
  > {
    if (!METHODS.has(input.method)) return { handled: false };
    const {localOwner,deviceId} = this.input;
    let destination: string | undefined;
    if (input.method === "session.toolOutput" && localOwner) {
      const request = parseToolOutputRequest(input.params);
      const {run} = request;
      if (run.execution === "conversation" && fromThisDevice(run.conversationId, deviceId)) {
        const authority = await localOwner.currentAuthority(run.conversationId);
        if (authority.state === "frozen" || authority.state === "importing")
          throw RpcErrors.busy("这个对话正在安全接管中，请稍后重试。");
        if (authority.state === "current" && authority.deviceId === deviceId) {
          const result = await readSessionToolOutput(request, page => localOwner.readToolOutput(page));
          return {handled:true,result};
        }
        // An adopted conversation belongs to the duty role even on its original device.
        destination = authority.deviceId;
      }
    }
    const current = destination ?? this.input.currentAnchorDeviceId();
    if (current === this.input.deviceId) {
      if (this.input.currentOwnerReady?.() === false) {
        throw RpcErrors.busy(
          "The current duty device is completing durable migration recovery",
        );
      }
      return { handled: false };
    }
    let remote = this.#remote.get(current);
    if (!remote) {
      remote = this.input.remoteFor(current);
      this.#remote.set(current, remote);
    }
    return {
      handled: true,
      result: await remote.dispatch(input.method, input.params, input.connection),
    };
  }
}

export class FirstPartyConversationMeshClient {
  readonly #active = new Map<number, ActivePoll>();

  constructor(
    private readonly client: MeshServiceClient,
    private readonly sourceDeviceId: string,
    private readonly onError?: (error: Error) => void,
  ) {}

  /** Current-anchor surface uses the channel's existing 1 MiB payload default.
   * Preflight a cold params value without materializing it or changing Mesh. */
  dispatchParamsByteLimit(method: string, connection: FirstPartyIngressConnection): number {
    const envelope = { v: 1, op: 'dispatch', surface: surfaceIdentity(this.sourceDeviceId, connection), method, params: null };
    return 1024 * 1024 - Buffer.byteLength(canonicalize(envelope)) + 4;
  }

  async dispatch(method: string, params: unknown, connection: FirstPartyIngressConnection, signal?: AbortSignal): Promise<unknown> {
    if (!METHODS.has(method)) throw new TypeError("First-party conversation method is not allowed");
    const surface = surfaceIdentity(this.sourceDeviceId, connection);
    this.#ensurePolling(surface, connection);
    // Poll 的暂时/稳定失败不等于接入面关闭；dispatch 跟随真正的 ingress 生命周期。
    const abort = new AbortController();
    const unsubscribe = connection.onClose(() => abort.abort());
    const cancel = () => abort.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      if (connection.closed || signal?.aborted) abort.abort();
      const response = await this.#request({ v: 1, op: "dispatch", surface, method, params: params === undefined ? {} : params }, abort.signal);
      if (connection.closed || abort.signal.aborted) {
        throw new MeshProtocolError("connection-closed", "First-party ingress was replaced during dispatch");
      }
      for (const notification of response.notifications) {
        if (!connection.closed && !abort.signal.aborted) connection.notify(notification.method, notification.params);
      }
      return response.result;
    } finally {
      signal?.removeEventListener('abort', cancel);
      unsubscribe();
    }
  }

  async close(connection: FirstPartyIngressConnection): Promise<void> {
    const active = this.#active.get(connection.id);
    if (active) this.#releasePolling(connection.id, active);
    if (!connection.surfacePrincipal || !connection.surfaceGeneration) return;
    await this.#request({
      v: 1,
      op: "close",
      surface: surfaceIdentity(this.sourceDeviceId, connection),
    }).catch(() => {});
  }

  #ensurePolling(surface: SurfaceIdentity, connection: FirstPartyIngressConnection): ActivePoll {
    if (connection.closed) throw new MeshProtocolError("connection-closed", "First-party ingress is closed");
    const existing = this.#active.get(connection.id);
    if (existing) return existing;
    const active: ActivePoll = {
      abort: new AbortController(),
      remove: () => {},
    };
    this.#active.set(connection.id, active);
    active.remove = connection.onClose(() => {
      void this.close(connection);
    });
    if (this.#isActive(connection, active)) void this.#poll(surface, connection, active);
    return active;
  }

  #isActive(connection: FirstPartyIngressConnection, active: ActivePoll): boolean {
    return !connection.closed && !active.abort.signal.aborted && this.#active.get(connection.id) === active;
  }

  async #poll(
    surface: SurfaceIdentity,
    connection: FirstPartyIngressConnection,
    active: ActivePoll,
  ): Promise<void> {
    while (
      !active.abort.signal.aborted &&
      !connection.closed &&
      this.#active.get(connection.id) === active
    ) {
      let stableFailure: unknown;
      let failed = false;
      let completed = false;
      await fulfillConnectionLifetimeObligation({
        stopSignal: active.abort.signal,
        attempt: async (signal) => {
          const response = await this.#request({ v: 1, op: "poll", surface }, signal);
          for (const notification of response.notifications) {
            if (this.#isActive(connection, active)) connection.notify(notification.method, notification.params);
          }
          completed = true;
        },
        shouldRetry: (error) => {
          if (isRetryablePollFailure(error)) return true;
          failed = true;
          stableFailure = error;
          return false;
        },
      });
      if (
        active.abort.signal.aborted ||
        connection.closed ||
        this.#active.get(connection.id) !== active
      ) return;
      if (failed) {
        this.#releasePolling(connection.id, active);
        this.onError?.(stableFailure instanceof Error
          ? stableFailure
          : new Error(String(stableFailure)));
        return;
      }
      if (!completed) return;
    }
  }

  #releasePolling(connectionId: number, active: ActivePoll): void {
    if (this.#active.get(connectionId) !== active) return;
    this.#active.delete(connectionId);
    active.abort.abort();
    active.remove();
  }

  async #request(command: Command, signal?: AbortSignal): Promise<Extract<Result, { ok: true }>> {
    const result = validateResult(decode(await this.client.request(
      FIRST_PARTY_CONVERSATION_MESH_SERVICE,
      encode(command),
      signal,
    )));
    if (!result.ok) throw new RpcAppError(result.error.code, result.error.message, result.error.data);
    return result;
  }
}

interface ActivePoll {
  readonly abort: AbortController;
  remove: () => void;
}

function isRetryablePollFailure(error: unknown): boolean {
  return (
    error instanceof MeshProtocolError &&
    (
      error.code === "connection-closed" ||
      error.code === "service-unavailable" ||
      error.code === "request-timeout"
    )
  ) || (
    error instanceof RpcAppError &&
    error.code === RPC_ERROR_CODES.BUSY
  );
}

let nextRelayId = 1_000_000;

class RelayConnection implements RpcConnection {
  readonly id = nextRelayId++;
  authenticated = true;
  readonly loopback: boolean;
  readonly clientInfo?: { readonly id?: string; readonly version?: string };
  readonly surfacePrincipal: string;
  readonly surfaceGeneration: number;
  readonly key: string;
  readonly principalKey: string;
  #closed = false;
  readonly #presentation = new SessionPresentationState(() => this.#closed);
  #queue: Uint8Array[] = [];
  #queueBytes = 0;
  #failure?: RpcAppError;
  #waiters = new Set<() => void>();
  #closeHandlers = new Set<() => void>();
  #tail: Promise<void> = Promise.resolve();

  isCurrentRelay(): boolean { return !this.#closed && this.current(this); }

  constructor(identity: SurfaceIdentity, private readonly current: (link: RelayConnection) => boolean) {
    this.loopback = identity.loopback;
    this.clientInfo = identity.client;
    this.surfacePrincipal = identity.surfacePrincipal;
    this.surfaceGeneration = identity.generation;
    this.key = surfaceKey(identity);
    this.principalKey = `${identity.deviceId}:${identity.surfacePrincipal}`;
  }

  get closed(): boolean { return this.#closed; }
  get writable(): boolean { return !this.#closed; }
  presentationProfile(conversationId: string): SessionPresentationProfile { return this.#presentation.presentationProfile(conversationId); }
  presentationSince(conversationId: string): number { return this.#presentation.presentationSince(conversationId); }
  observationRevision(conversationId: string): number { return this.#presentation.observationRevision(conversationId); }
  setPresentationProfile(conversationId: string, profile: SessionPresentationProfile): boolean { return this.#presentation.setPresentationProfile(conversationId, profile); }
  dropPresentationProfile(conversationId: string): void { this.#presentation.dropPresentationProfile(conversationId); }
  sendSuccess(): void {}
  sendError(): void {}
  notify(method: string, params?: unknown): void { this.tryNotify(method, params); }
  tryNotify(method: string, params?: unknown): boolean {
    if (this.#closed) return false;
    let notification: Uint8Array;
    try { notification = encode({ method, params: params ?? null }); }
    catch { this.#fail('First-party conversation notification cannot be encoded'); return false; }
    if (notification.byteLength + REPLY_PREFIX.byteLength + Buffer.byteLength('],"ok":true,"v":1}') > RELAY_RESPONSE_BYTES ||
        this.#queue.length >= 1024 || this.#queueBytes + notification.byteLength > RELAY_QUEUE_BYTES) {
      this.#fail('First-party conversation notification relay exceeded capacity; reconnect and reload conversation history');
      return false;
    }
    this.#queue.push(notification);
    this.#queueBytes += notification.byteLength;
    for (const wake of this.#waiters) wake();
    this.#waiters.clear();
    return true;
  }
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#presentation.clear();
    this.#queue = [];
    this.#queueBytes = 0;
    for (const handler of this.#closeHandlers) handler();
    this.#closeHandlers.clear();
    for (const wake of this.#waiters) wake();
    this.#waiters.clear();
  }
  onClose(handler: () => void): () => void {
    if (this.#closed) { handler(); return () => {}; }
    this.#closeHandlers.add(handler);
    return () => this.#closeHandlers.delete(handler);
  }
  serial<T>(operation: () => Promise<T>): Promise<T> {
    const current = () => {
      if (this.#failure) throw this.#failure;
      if (this.#closed) throw RpcErrors.busy('First-party conversation surface is closed');
      return operation();
    };
    const result = this.#tail.then(current, current);
    this.#tail = result.then(() => {}, () => {});
    return result;
  }
  #fail(message: string): void {
    this.#failure ??= new RpcAppError(RPC_ERROR_CODES.INTERNAL_ERROR, message);
    this.close();
  }
  reply(result?: unknown): Uint8Array {
    if (this.#failure) throw this.#failure;
    if (this.#closed) throw RpcErrors.busy('First-party conversation surface is closed');
    const suffix = Buffer.from(`],"ok":true${result === undefined ? '' : `,"result":${canonicalize(result)}`},"v":1}`);
    let bytes = REPLY_PREFIX.byteLength + suffix.byteLength;
    if (bytes > RELAY_RESPONSE_BYTES) {
      this.#fail('First-party conversation result exceeded relay capacity; reconnect and reload conversation history');
      throw this.#failure;
    }
    const chunks: Uint8Array[] = [REPLY_PREFIX];
    let count = 0, sentBytes = 0;
    for (const item of this.#queue) {
      const addition = item.byteLength + (count ? 1 : 0);
      if (bytes + addition > RELAY_RESPONSE_BYTES) break;
      if (count) chunks.push(Buffer.from(','));
      chunks.push(item); bytes += addition; sentBytes += item.byteLength; count++;
    }
    chunks.push(suffix);
    const reply = Buffer.concat(chunks, bytes);
    this.#queue.splice(0, count); this.#queueBytes -= sentBytes;
    return reply;
  }
  async poll(signal: AbortSignal): Promise<Uint8Array> {
    if (this.#queue.length > 0 || this.#closed || signal.aborted) return this.reply();
    await new Promise<void>((resolve) => {
      let timeout: ReturnType<typeof setTimeout>;
      const done = () => {
        clearTimeout(timeout);
        signal.removeEventListener("abort", done);
        this.#waiters.delete(done);
        resolve();
      };
      timeout = setTimeout(done, 20_000);
      this.#waiters.add(done);
      signal.addEventListener("abort", done, { once: true });
    });
    return this.reply();
  }
}

function surfaceIdentity(deviceId: string, connection: FirstPartyIngressConnection): SurfaceIdentity {
  if (!connection.authenticated || !connection.surfacePrincipal || !connection.surfaceGeneration) {
    throw new TypeError("First-party conversation relay requires an authenticated stable surface");
  }
  return {
    deviceId,
    surfacePrincipal: connection.surfacePrincipal,
    connectionId: String(connection.id),
    generation: connection.surfaceGeneration,
    loopback: connection.loopback,
    ...(connection.clientInfo ? { client: connection.clientInfo } : {}),
  };
}

function surfaceKey(identity: SurfaceIdentity): string {
  return `${identity.deviceId}:${identity.surfacePrincipal}:${identity.generation}:${identity.connectionId}`;
}

function validateCommand(value: unknown, peerDeviceId: string): Command {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("First-party conversation command is invalid");
  const command = value as Partial<Command>;
  const commandKeys = Object.keys(command).sort();
  const surface = (command as { surface?: unknown }).surface;
  if (!surface || typeof surface !== "object" || Array.isArray(surface)) throw new TypeError("First-party conversation surface identity is missing");
  const identity = surface as Partial<SurfaceIdentity>;
  if (
    command.v !== 1 ||
    (command.op !== "dispatch" && command.op !== "poll" && command.op !== "close") ||
    identity.deviceId !== peerDeviceId ||
    typeof identity.surfacePrincipal !== "string" || !identity.surfacePrincipal.startsWith("rpc:") ||
    typeof identity.connectionId !== "string" || identity.connectionId.length === 0 ||
    !Number.isSafeInteger(identity.generation) || (identity.generation ?? 0) < 1 ||
    typeof identity.loopback !== "boolean"
  ) throw new TypeError("First-party conversation command identity is invalid");
  const expectedKeys = command.op === "dispatch"
    ? ["method", "op", "params", "surface", "v"]
    : ["op", "surface", "v"];
  if (canonicalize(commandKeys) !== canonicalize(expectedKeys)) {
    throw new TypeError("First-party conversation command shape is invalid");
  }
  const surfaceKeys = Object.keys(identity).sort();
  const expectedSurfaceKeys = identity.client === undefined
    ? ["connectionId", "deviceId", "generation", "loopback", "surfacePrincipal"]
    : ["client", "connectionId", "deviceId", "generation", "loopback", "surfacePrincipal"];
  if (canonicalize(surfaceKeys) !== canonicalize(expectedSurfaceKeys)) {
    throw new TypeError("First-party conversation surface shape is invalid");
  }
  if (command.op === "dispatch" && (typeof command.method !== "string" || !METHODS.has(command.method))) {
    throw new TypeError("First-party conversation command method is invalid");
  }
  return command as Command;
}

function validateResult(value: unknown): Result {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("First-party conversation result is invalid");
  const result = value as Partial<Result>;
  if (result.v !== 1 || typeof result.ok !== "boolean") throw new TypeError("First-party conversation result is invalid");
  if (!result.ok) {
    const error = (result as { error?: unknown }).error;
    if (!error || typeof error !== "object" || typeof (error as { code?: unknown }).code !== "number" || typeof (error as { message?: unknown }).message !== "string") {
      throw new TypeError("First-party conversation error is invalid");
    }
    const errorKeys = Object.keys(error).sort();
    if (
      canonicalize(Object.keys(result).sort()) !== canonicalize(["error", "ok", "v"]) ||
      ![
        canonicalize(["code", "message"]),
        canonicalize(["code", "data", "message"]),
      ].includes(canonicalize(errorKeys))
    ) throw new TypeError("First-party conversation error shape is invalid");
    return result as Result;
  }
  const notifications = (result as { notifications?: unknown }).notifications;
  if (!Array.isArray(notifications)) throw new TypeError("First-party conversation notifications are invalid");
  const successKeys = Object.keys(result).sort();
  if (![
    canonicalize(["notifications", "ok", "v"]),
    canonicalize(["notifications", "ok", "result", "v"]),
  ].includes(canonicalize(successKeys))) throw new TypeError("First-party conversation success shape is invalid");
  for (const notification of notifications) {
    if (
      !notification ||
      typeof notification !== "object" ||
      Array.isArray(notification) ||
      canonicalize(Object.keys(notification).sort()) !== canonicalize(["method", "params"]) ||
      typeof (notification as { method?: unknown }).method !== "string"
    ) throw new TypeError("First-party conversation notification is invalid");
  }
  return result as Result;
}

function encode(value: unknown): Uint8Array { return Buffer.from(canonicalize(value)); }
function decode(value: Uint8Array): unknown { return JSON.parse(Buffer.from(value).toString("utf8")); }
