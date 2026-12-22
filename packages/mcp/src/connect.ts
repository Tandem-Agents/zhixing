/**
 * 建链原语 —— 造 transport → connect → 首次 tools/list。
 *
 * 常驻连接（hub）与一次性探测（probe）共用同一套安全连接路径（同一个 createTransport：
 * SSRF-safe fetch / env 白名单），避免出现第二条连接旁路而安全策略漂移。
 */

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { NetworkPolicy } from "@zhixing-ai/network";
import { McpStageError, McpStdioSpawnError, waitForMcpClose, type McpFailureStage } from "./failure.js";
import type {
  CreatedTransport,
  CreateTransportOptions,
} from "./transport.js";
import type { McpServerSpec, McpToolDescriptor } from "./types.js";
import { supportedSchema } from "./mapping.js";

/** 知行作为 MCP client 向 server 申报的身份。 */
export const CLIENT_INFO = { name: "zhixing", version: "0.1.0" };

// SDK 与默认传输实现（含网络出口栈）只在首次真正建链时加载，不进入宿主启动的模块图；
// 加载完成后同步复用，建链时序与静态导入一致。
let sdkClient: typeof Client | undefined;
let defaultTransport: CreateTransportFn | undefined;
async function loadSdkClient(): Promise<typeof Client> {
  return sdkClient ??= (await import("@modelcontextprotocol/sdk/client/index.js")).Client;
}
async function loadDefaultTransport(): Promise<CreateTransportFn> {
  return defaultTransport ??= (await import("./transport.js")).createTransport;
}

/** transport 构造函数签名 —— 默认按 spec 造真实 transport，测试可注入内存传输。 */
export type CreateTransportFn = (
  spec: McpServerSpec,
  options: CreateTransportOptions,
) => CreatedTransport;

export interface ConnectedTools {
  readonly client: Client;
  readonly tools: McpToolDescriptor[];
  readonly available: McpToolDescriptor[];
}

export interface McpConnection {
  readonly signal: AbortSignal;
  readonly stopped: AbortSignal;
  connectAndListTools(): Promise<ConnectedTools>;
  close(cancelStartup?: boolean): Promise<void>;
}

/** One transport per attempt, from startup through its final close receipt. */
export function createMcpConnection(
  spec: McpServerSpec,
  opts: {
    createTransport?: CreateTransportFn;
    proxy?: NetworkPolicy["proxy"];
    timeoutMs: number;
    signal?: AbortSignal;
    createStdioProcess?: CreateTransportOptions["createStdioProcess"];
    onDisconnect?: (error?: McpStageError) => void;
  },
): McpConnection {
  const lifetime = new AbortController();
  const signal = opts.signal ? AbortSignal.any([lifetime.signal, opts.signal]) : lifetime.signal;
  const stopped = new AbortController();
  let created: CreatedTransport | undefined;
  let closing: Promise<void> | undefined;

  // The SDK also requests close on a failed handshake. Only this owner closes
  // the transport. A timeout ends the wait, never the receipt subscription.
  function close(cancelStartup = false): Promise<void> {
    // A pending launch checks this signal before resuming a suspended process.
    // An established service gets its normal stdin/transport shutdown first.
    if (cancelStartup) lifetime.abort();
    return closing ??= Promise.resolve().then(async () => {
      if (!created) return stopped.abort();
      const { transport, dispose } = created;
      const stop = Promise.resolve().then(() => stopped.signal.aborted ? undefined : transport.close())
        .then(() => stopped.abort());
      const release = dispose && Promise.resolve().then(dispose);
      const results = await waitForMcpClose(Promise.allSettled([stop, release]));
      for (const result of results) if (result.status === "rejected") throw result.reason;
    }).catch(error => {
      throw new McpStageError("disconnected", error);
    }).finally(() => lifetime.abort());
  }

  async function connectAndListTools() {
    let stage: McpFailureStage = spec.transport === "stdio" ? "spawn" : "connect";
    const timeout = setTimeout(() => lifetime.abort(Error("MCP connection timeout")), opts.timeoutMs);
    try {
      const create = opts.createTransport ?? defaultTransport ?? await loadDefaultTransport();
      const SdkClient = sdkClient ?? await loadSdkClient();
      lifetime.signal.throwIfAborted();
      if (closing) throw Error("MCP connection closed");
      created = create(spec, { proxy: opts.proxy, createStdioProcess: opts.createStdioProcess, signal });
      const client = new SdkClient(CLIENT_INFO, { capabilities: {} });
      // SDK initialization can fire and forget close(). Keep the actual
      // outcome for the owner waiting on the same operation.
      client.close = () => close().catch(() => {});
      client.onclose = () => {
        stopped.abort();
        opts.onDisconnect?.();
      };
      client.onerror = error => {
        if (error instanceof McpStageError && error.stage === "disconnected") {
          opts.onDisconnect?.(error);
          lifetime.abort(error);
        }
      };
      signal.throwIfAborted();
      stage = "connect";
      // SDK request timeouts start only *after* transport.start().
      let interrupted!: () => void;
      const interruption = new Promise<never>((_, reject) => {
        interrupted = () => reject(signal.reason);
        signal.addEventListener("abort", interrupted, { once: true });
      });
      const request = { timeout: opts.timeoutMs, signal };
      try {
        await Promise.race([client.connect(created.transport, request), interruption]);
      } finally {
        signal.removeEventListener("abort", interrupted);
      }
      stage = "list-tools";
      const listed = await client.listTools({}, request);
      const tools = listed.tools.map(toDescriptor);
      const available = tools.filter(supportedSchema);
      return { client, tools, available };
    } catch (err) {
      if (err instanceof McpStdioSpawnError || err instanceof McpStageError) throw err;
      throw new McpStageError(stage, err);
    } finally {
      clearTimeout(timeout);
    }
  }

  return { connectAndListTools, close, stopped: stopped.signal, signal };
}

/** SDK 的 tool 描述 → 知行中性 McpToolDescriptor（只取映射层需要的字段）。 */
export function toDescriptor(tool: {
  name: string;
  description?: string;
  inputSchema: unknown;
  annotations?: { readOnlyHint?: boolean };
}): McpToolDescriptor {
  const descriptor: McpToolDescriptor = {
    name: tool.name,
    inputSchema: tool.inputSchema,
  };
  if (typeof tool.description === "string") {
    descriptor.description = tool.description;
  }
  if (typeof tool.annotations?.readOnlyHint === "boolean") {
    descriptor.readOnlyHint = tool.annotations.readOnlyHint;
  }
  return descriptor;
}
