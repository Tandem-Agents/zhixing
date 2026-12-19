/**
 * MCP transport 构造 —— 把"按 server 规格造出 SDK transport"这一关注点隔离在此。
 * hub 只依赖本模块的 createTransport；新增传输方式时只动这里、hub 不变。
 *
 * 返回 transport + 可选 dispose：http transport 注入的 SSRF-safe fetch 持有 undici
 * 连接池，需在断开时显式释放（dispose）；stdio 无额外资源（子进程由 transport.close kill）。
 */

import { getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { createSafeFetch, type NetworkPolicy } from "@zhixing-ai/network";
import { filterDangerousEnv } from "./env-security.js";
import { extractErrorCode, McpStdioSpawnError } from "./failure.js";
import type { McpServerSpec } from "./types.js";
import { MCP_FRAME_BYTES, OwnedMcpStdioTransport, startStdioProcess, type McpStdioProcessFactory } from './owned-stdio.js';

/**
 * 包裹 stdio transport 的未完成 `start()` 阶段，捕获子进程 spawn 错误（如 ENOENT）
 * 并转化为无秘密的 `McpStdioSpawnError`，阻断原始命令行/路径/env 泄漏到异常文案。
 */
export function wrapStdioTransportStart(transport: Transport): Transport {
  const originalStart = transport.start.bind(transport);
  let started = false;
  transport.start = async () => {
    let capturedSpawnError: Error | undefined;
    const previousOnError = transport.onerror;
    const interceptError = (err: Error) => {
      if (!started && !capturedSpawnError) {
        capturedSpawnError = err;
      }
      previousOnError?.(err);
    };
    transport.onerror = interceptError;
    try {
      await originalStart();
      if (capturedSpawnError) {
        throw new McpStdioSpawnError(extractErrorCode(capturedSpawnError));
      }
      started = true;
    } catch (err) {
      if (err instanceof McpStdioSpawnError) throw err;
      const source = capturedSpawnError ?? err;
      throw new McpStdioSpawnError(extractErrorCode(source));
    } finally {
      if (transport.onerror === interceptError) {
        transport.onerror = previousOnError;
      }
    }
  };
  return transport;
}

export interface CreateTransportOptions {
  /** 网络代理配置 —— http transport 的 SSRF-safe fetch 据此继承 network.proxy。 */
  proxy?: NetworkPolicy["proxy"];
  createStdioProcess?: McpStdioProcessFactory;
  signal?: AbortSignal;
}

/** transport 及其额外资源清理。 */
export interface CreatedTransport {
  transport: Transport;
  /** 释放额外资源（http 连接池）。stdio 无需（子进程由 transport.close kill）。 */
  dispose?: () => Promise<void>;
}

export function createTransport(
  spec: McpServerSpec,
  options: CreateTransportOptions = {},
): CreatedTransport {
  if (spec.transport === "stdio") {
    if (!spec.command) {
      throw new Error(
        `MCP server "${spec.serverId}" 声明为 stdio 但未提供 command`,
      );
    }
    const create = options.createStdioProcess ?? startStdioProcess;
    const env = { ...getDefaultEnvironment(), ...(spec.env ? filterDangerousEnv(spec.env).safe : {}) };
    return {
      transport: wrapStdioTransportStart(new OwnedMcpStdioTransport(() =>
        create(spec.command!, spec.args ?? [], env, options.signal))),
    };
  }

  if (!spec.url) {
    throw new Error(`MCP server "${spec.serverId}" 声明为 http 但未提供 url`);
  }
  // 出站经 @zhixing-ai/network 的 SSRF-safe fetch（继承 network.proxy + SSRF egress
  // 防护），不走 SDK 默认的全局 fetch。fetch 持有连接池，断开时经 dispose 释放。
  const fetch = createSafeFetch({ proxy: options.proxy });
  const transport = new StreamableHTTPClientTransport(new URL(spec.url), {
    fetch: async (url, init) => limitMcpResponse(await fetch(url, init)),
    ...(spec.headers && { requestInit: { headers: spec.headers } }),
  });
  return { transport, dispose: () => fetch.close() };
}

/** JSON has a single envelope. SSE has one per blank-line-delimited event. */
export function limitMcpResponse(response: Response): Response {
  if (!response.body) return response;
  const events = response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream");
  let size = 0, line = 0, cr = false;
  const check = () => { if (size > MCP_FRAME_BYTES) throw Error("MCP message size limit exceeded"); };
  const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (events) {
        for (const byte of chunk) {
          if (byte === 10 && cr) { cr = false; continue; }
          cr = byte === 13;
          size++;
          check();
          if (cr || byte === 10) {
            if (!line) size = 0;
            line = 0;
          } else line++;
        }
      } else {
        size += chunk.byteLength;
        check();
      }
      controller.enqueue(chunk);
    },
  }));
  return new Response(stream, response);
}
