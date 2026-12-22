/**
 * 连接层 McpHub —— 管理所有 MCP server 的连接，对上层只暴露"列工具 / 调工具 / 状态 / 关闭"。
 *
 * 职责单一、与集成层解耦：hub 只做连接 + 协议（SDK Client），产出中性的工具目录
 * 与一个 McpCallFn；把目录映射成知行 ToolDefinition 是映射层的事，hub 不反向依赖
 * 装配 / cli。
 *
 * 建链失败及被动断开后按指数退避重连。旧 stdio 进程未证停时保留其服务编号，
 * 收到停止回执后按当前配置恢复。仅确认策略变化不重建连接。
 *
 * 空 server 列表时所有方法天然 no-op（connectAll 空跑、catalog 返回 []、callTool
 * 返回 isError、dispose 空），故 hub 引用恒非空、调用方无需任何判空分支。
 */

import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { LogRecordPort, LogResult } from "@zhixing-ai/core/logging";
import { pickMcpExplicitConfirmPolicy } from "@zhixing-ai/core/mcp-management";
import type { NetworkPolicy } from "@zhixing-ai/network";
import {
  createMcpConnection,
  type ConnectedTools,
  type CreateTransportFn,
  type McpConnection,
} from "./connect.js";
import {
  classifyMcpPublicFailure,
  formatMcpPublicFailure,
  formatMcpShortError,
  type McpPublicFailure,
} from "./failure.js";
import { toToolResult, type McpCallOutcome } from "./result.js";
import type {
  McpCallFn,
  McpServerContext,
  McpServerSpec,
  McpToolDescriptor,
  McpTransportKind,
} from "./types.js";

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
/** 后台重连的退避：首次 1s，每次翻倍，封顶 30s 后等间隔无限重试（server 恢复即自愈）。 */
const RECONNECT_BASE_DELAY_MS = 1_000;
const RECONNECT_MAX_DELAY_MS = 30_000;

/** 一个已连接 server 暴露给上层的工具目录。 */
export interface McpServerCatalog {
  server: McpServerContext;
  tools: McpToolDescriptor[];
}

/**
 * 一个 server 的运行时状态快照 —— 供用户面板展示全量 server（含未连上、后台重试中的）。
 *
 * 与 `catalog()` 的区别：catalog 只返回 connected 的（喂给映射层装配工具），
 * serverStatuses 返回**所有**受管（启用）server 的运行态（含 connecting）。
 */
export interface McpServerStatus {
  serverId: string;
  transport: McpTransportKind;
  /** connected：工具可用；connecting：未连上、后台退避重试中（error 带最近一次失败原因）。 */
  status: "connected" | "connecting";
  /** 当前可用工具数（仅 connected 非 0）。 */
  toolCount: number;
  /** 连接失败或已隔离的工具声明，仅显示无秘密分类。 */
  error?: string;
}

export interface McpServerStatusV2 extends McpServerStatus {
  /** 结构化公共失败归因。 */
  failure?: McpPublicFailure;
}

export interface McpHub {
  /** 并发连接所有 server（单 server 失败被隔离、不阻塞其余）。装配前调用一次。 */
  connectAll(): Promise<void>;
  /**
   * 热重载：以新规格集增量调整连接 —— 新增的 connect、移除的 disconnect、规格变更的
   * 重连（先断后连）、未变的保持不动。供配置变更时调用，hub 跨 runtime 重建存活，
   * 不会误断未变 server。
   */
  applyConfig(specs: readonly McpServerSpec[]): Promise<void>;
  /** 已连接 server 的工具目录（未连上的 server 不出现）。 */
  catalog(): McpServerCatalog[];
  /** 全部受管 server 的运行时状态（含 connecting）—— 维持兼容 4/5 键供旧状态面板展示。 */
  serverStatuses(): McpServerStatus[];
  /** 全部受管 server 的 v2 运行时状态（额外携带结构化 `failure`）。 */
  serverStatusesV2(): McpServerStatusV2[];
  /** 调用某 server 的工具；server 不可用返回 isError，abort 时让异常冒泡。 */
  callTool: McpCallFn;
  /** 关闭所有连接 / 子进程，清理重连定时器。 */
  dispose(): Promise<void>;
}

export interface McpHubOptions {
  records?: LogRecordPort;
  /** 单 server 连接 + 首次 tools/list 的超时（毫秒）。 */
  connectTimeoutMs?: number;
  /** 网络代理配置 —— 透传给 http transport 的 SSRF-safe fetch（继承 network.proxy）。 */
  networkProxy?: NetworkPolicy["proxy"];
  /** transport 构造注入点 —— 默认按 spec 造真实 transport，测试可注入内存传输。 */
  createTransport?: CreateTransportFn;
}

const unsupportedSchema = { stage: "list-tools", reason: "unsupported-schema" } as const;

type Owner = {
  state: "active";
  transport: McpTransportKind;
  session: McpConnection;
  opening: Promise<void>;
  connected?: ConnectedTools;
};
type Connection =
  | Owner
  | { state: "closing"; done: Promise<boolean> }
  | { state: "unconfirmed"; failure: McpPublicFailure }
  | { state: "retry"; timer: ReturnType<typeof setTimeout>; failure?: McpPublicFailure };

export function createMcpHub(
  specs: readonly McpServerSpec[],
  options: McpHubOptions = {},
): McpHub {
  // Configuration controls demand. Only the owner of the previous transport
  // can hand the server ID back, even if demand temporarily disappears.
  const connections = new Map<string, Connection>();
  const declarations = new WeakMap<McpToolDescriptor, symbol>();
  let desired = targets(specs);

  // A transport replacement invalidates old mapped tools. A reconnect or
  // policy-only refresh can retain compatible declarations for existing runs.
  function targets(specs: readonly McpServerSpec[], previous?: Map<string, { spec: McpServerSpec; identity: symbol }>) {
    return new Map(specs.map(input => {
      const spec = structuredClone(input);
      const old = previous?.get(spec.serverId);
      const identity = old && specEqual(old.spec, spec) ? old.identity : Symbol();
      return [spec.serverId, { spec, identity }];
    }));
  }

  function matches(expected: McpToolDescriptor, actual: McpToolDescriptor): boolean {
    return expected === actual || (declarations.get(expected) === declarations.get(actual) &&
      (expected.readOnlyHint === true) === (actual.readOnlyHint === true) &&
      isDeepStrictEqual(expected.inputSchema, actual.inputSchema));
  }

  function retry(id: string, attempt: number, failure?: McpPublicFailure): void {
    const delay = Math.min(RECONNECT_BASE_DELAY_MS * 2 ** attempt, RECONNECT_MAX_DELAY_MS);
    const timer = setTimeout(() => {
      if (connections.get(id) !== waiting) return;
      connections.delete(id);
      void connectOne(id, attempt + 1);
    }, delay);
    timer.unref();
    const waiting: Connection = { state: "retry", timer, failure };
    connections.set(id, waiting);
    options.records?.record(() => ({
      event: "retry", result: "unknown", data: {
        server: id, attempt,
        ...(failure && { failureStage: failure.stage, failureReason: failure.reason }),
        ...(failure?.statusCode !== undefined && { statusCode: failure.statusCode }),
      },
    }));
  }

  /** Withdraw synchronously. Active shutdown, failed startup and passive
   * disconnect all await the same bounded close of this specific owner. */
  function disconnect(id: string, reconnect?: { attempt: number; failure?: McpPublicFailure }): Promise<boolean> {
    const conn = connections.get(id);
    if (!conn) return Promise.resolve(true);
    if (conn.state === "closing") return conn.done;
    if (conn.state === "unconfirmed") return Promise.resolve(false);
    if (conn.state === "retry") {
      clearTimeout(conn.timer);
      connections.delete(id);
      return Promise.resolve(true);
    }
    const { session, transport } = conn;
    const done = session.close(!conn.connected).then(() => true, () => false).then(confirmed => {
      options.records?.record({ event: "closed", result: confirmed ? "success" : "unknown", data: { server: id } });
      if (transport === "stdio" && !session.stopped.aborted) {
        const held: Connection = { state: "unconfirmed", failure: { stage: "disconnected", reason: "unknown" } };
        connections.set(id, held);
        session.stopped.addEventListener("abort", () => {
          if (connections.get(id) !== held) return;
          connections.delete(id);
          void connectOne(id);
        }, { once: true });
      } else {
        connections.delete(id);
        if (reconnect && desired.has(id)) retry(id, reconnect.attempt, reconnect.failure);
      }
      return confirmed;
    });
    connections.set(id, { state: "closing", done });
    return done;
  }

  async function connectOne(id: string, attempt = 0): Promise<void> {
    const target = desired.get(id);
    if (!target) return;
    const { spec, identity } = target;
    const prior = connections.get(id);
    if (prior?.state === "closing") await prior.done;
    const current = connections.get(id);
    if (desired.get(id)?.identity !== identity) return;
    if (current?.state === "active") return current.opening;
    if (current?.state === "unconfirmed" || current?.state === "closing") return;
    if (current) clearTimeout(current.timer);

    const session = createMcpConnection(spec, {
      createTransport: options.createTransport,
      proxy: options.networkProxy,
      timeoutMs: options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      onDisconnect: error => {
        if (connections.get(id) === owner && owner.connected) void disconnect(id, {
          attempt: 0, failure: error && classifyMcpPublicFailure("disconnected", error),
        });
      },
    });
    const owner: Owner = {
      state: "active", transport: spec.transport, session,
      opening: Promise.resolve().then(async () => {
        options.records?.record(() => ({ event: "connecting", data: { server: id, transport: spec.transport } }));
        try {
          const connected = await session.connectAndListTools();
          if (connections.get(id) !== owner) return;
          if (session.stopped.aborted || session.signal.aborted) throw Error("MCP connection closed");
          for (const tool of connected.available) declarations.set(tool, identity);
          owner.connected = connected;
          options.records?.record(() => ({
            event: "connected", result: "success", data: { server: id, toolCount: connected.available.length },
          }));
        } catch (error) {
          if (connections.get(id) !== owner) return;
          const stage = spec.transport === "stdio" ? "spawn" : "connect";
          await disconnect(id, { attempt, failure: classifyMcpPublicFailure(stage, error) });
        }
      }),
    };
    connections.set(id, owner);
    await owner.opening;
  }

  function statuses(extended: boolean): McpServerStatusV2[] {
    const result: McpServerStatusV2[] = [];
    for (const [serverId, { spec: { transport } }] of desired) {
      const conn = connections.get(serverId);
      if (!conn) continue;
      const connected = conn.state === "active" ? conn.connected : undefined;
      const failure = connected && connected.available.length !== connected.tools.length
        ? unsupportedSchema : "failure" in conn && conn.failure;
      result.push({
        serverId, transport, status: connected ? "connected" : "connecting",
        toolCount: connected?.available.length ?? 0,
        ...(failure && { error: formatMcpShortError(failure) }),
        ...(extended && failure && { failure }),
      });
    }
    return result;
  }

  return {
    async connectAll() {
      await Promise.allSettled([...desired.keys()].map(id => connectOne(id)));
    },

    async applyConfig(newSpecs) {
      const previous = desired;
      desired = targets(newSpecs, previous);
      const ids = new Set([...previous.keys(), ...desired.keys()]);
      await Promise.allSettled([...ids].map(async id => {
        const before = previous.get(id), next = desired.get(id);
        if (before && before.identity === next?.identity) return;
        if (before) await disconnect(id);
        if (next && desired.get(id)?.identity === next.identity) await connectOne(id);
      }));
    },

    catalog() {
      const result: McpServerCatalog[] = [];
      for (const [serverId, { spec }] of desired) {
        const conn = connections.get(serverId);
        if (conn?.state !== "active" || !conn.connected) continue;
        const server = { serverId, transport: spec.transport, ...pickMcpExplicitConfirmPolicy(spec) };
        result.push({ server, tools: [...conn.connected.tools] });
      }
      return result;
    },

    serverStatuses: () => statuses(false),
    serverStatusesV2: () => statuses(true),

    callTool: async (serverId, toolName, input, callOptions) => {
      const records = callOptions.records ?? options.records;
      const refs = [{ kind: "mcpAttempt", id: randomUUID() }, ...(callOptions.toolCallId ? [{ kind: "toolCall", id: callOptions.toolCallId }] : [])];
      const started = performance.now();
      let result: LogResult = "unknown";
      let failure: McpPublicFailure | undefined;
      let outputChars: number | undefined;
      const conn = connections.get(serverId);
      const expected = callOptions.declaration;
      const connected = conn?.state === "active" && conn.connected;
      if (!connected || !connected.available.some(tool =>
        tool.name === toolName && (!expected || expected.name === toolName && matches(expected, tool)))) {
        const unavailableFailure: McpPublicFailure = connected && connected.tools.some(tool =>
          tool.name === toolName && !connected.available.includes(tool))
          ? unsupportedSchema : (conn && "failure" in conn ? conn.failure : undefined) ?? {
          stage: "disconnected",
          reason: "closed",
        };
        records?.record(() => ({
          event: "returned",
          refs,
          result: "refused",
          data: {
            server: serverId,
            tool: toolName,
            failureStage: unavailableFailure.stage,
            failureReason: unavailableFailure.reason,
            ...(unavailableFailure.statusCode !== undefined
              ? { statusCode: unavailableFailure.statusCode }
              : {}),
          },
        }));
        return {
          content: formatMcpPublicFailure(serverId, toolName, unavailableFailure),
          executionEvidence: { effectNotStarted: true, writerStopped: true, noExternalJob: true },
          isError: true,
        };
      }
      records?.record(() => ({ event: "requested", refs, data: { server: serverId, tool: toolName } }));
      try {
        const outcome = await connected.client.callTool(
          { name: toolName, arguments: input },
          undefined,
          { signal: callOptions.signal ? AbortSignal.any([callOptions.signal, conn.session.signal]) : conn.session.signal },
        );
        const callOutcome = outcome as McpCallOutcome;
        const returned = toToolResult(callOutcome);
        if (callOutcome.isError !== true && returned.isError !== true) {
          result = "success";
          outputChars = returned.content.length;
          return returned;
        }
        const contentBlocks = Array.isArray(callOutcome.content)
          ? callOutcome.content.length
          : callOutcome.toolResult !== undefined
            ? 1
            : 0;
        const contentBytes = Buffer.byteLength(returned.content, "utf8");
        failure = {
          stage: "call-tool",
          reason: "tool-error-result",
          contentBlocks,
          contentBytes,
        };
        result = "failure";
        const formatted = formatMcpPublicFailure(serverId, toolName, failure);
        outputChars = formatted.length;
        return { content: formatted, isError: true };
      } catch (err) {
        // abort 让异常冒泡，交 tool-executor 统一中断；其余协议 / 连接错误转无秘密 McpPublicFailure。
        if (callOptions.signal?.aborted) throw err;
        failure = classifyMcpPublicFailure("call-tool", err);
        // After handoff the transport cannot rule out delivery. An explicit
        // error result above is a receipt, a lost reply is not.
        const formatted = formatMcpPublicFailure(serverId, toolName, failure);
        outputChars = formatted.length;
        return {
          content: formatted,
          isError: true,
          executionEvidence: { writerStopped: false, effectFailedCleanly: false },
        };
      } finally {
        records?.record(() => ({
          event: "returned",
          refs,
          result,
          data: {
            server: serverId,
            tool: toolName,
            ...(failure
              ? {
                  failureStage: failure.stage,
                  failureReason: failure.reason,
                  ...(failure.statusCode !== undefined ? { statusCode: failure.statusCode } : {}),
                  ...(failure.contentBlocks !== undefined ? { contentBlocks: failure.contentBlocks } : {}),
                  ...(failure.contentBytes !== undefined ? { contentBytes: failure.contentBytes } : {}),
                }
              : {}),
            outputChars,
            duration: performance.now() - started,
          },
        }));
      }
    },

    async dispose() {
      desired.clear();
      const closed = await Promise.allSettled([...connections.keys()].map(id => disconnect(id)));
      options.records?.record({
        event: "closed", result: closed.every(entry => entry.status === "fulfilled" && entry.value) ? "success" : "unknown",
        data: { server: "all" },
      });
    },
  };
}

/** 规格是否等价 —— 决定 applyConfig 是否需要重连某 server（serverId 由 Map key 比较，此处不重复）。 */
function specEqual(a: McpServerSpec, b: McpServerSpec): boolean {
  return (
    a.transport === b.transport &&
    a.command === b.command &&
    a.url === b.url &&
    stringArrayEqual(a.args, b.args) &&
    stringRecordEqual(a.headers, b.headers) &&
    stringRecordEqual(a.env, b.env)
  );
}

function stringArrayEqual(
  a?: readonly string[],
  b?: readonly string[],
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

function stringRecordEqual(
  a?: Record<string, string>,
  b?: Record<string, string>,
): boolean {
  if (a === b) return true;
  const aKeys = a ? Object.keys(a) : [];
  const bKeys = b ? Object.keys(b) : [];
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((k) => a?.[k] === b?.[k]);
}
