import type { EventEmitter } from 'node:events';
import type { Readable, Writable } from 'node:stream';
import { deserializeMessage, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { McpStageError, waitForMcpClose } from './failure.js';

/** Composition port: the embedding process owns creation and actual exit.
 * MCP retains protocol/environment policy and never imports a CLI lifecycle. */
export type McpStdioProcessFactory = (command: string, args: readonly string[], env: NodeJS.ProcessEnv, signal?: AbortSignal) => {
  readonly child: EventEmitter & { readonly stdin: Writable; readonly stdout: Readable; readonly stderr: Readable; kill(signal?: NodeJS.Signals): unknown };
  readonly ready: Promise<void>;
  readonly closed: Promise<unknown>;
};

// One protocol envelope, including fields not rendered to the model. Oversize
// input cannot certify a result; let the caller see the lost response.
export const MCP_FRAME_BYTES = 1024 * 1024;

type Owner = ReturnType<McpStdioProcessFactory> & { terminate?: () => void };
export async function startStdioProcess(...[command, args, env, signal]: Parameters<McpStdioProcessFactory>): Promise<Owner> {
  const { spawnManagedStdio, UnverifiedProcessTerminationError } = await import('@zhixing-ai/core/interrupt');
  const owner = await spawnManagedStdio(command, args, env, signal).catch(error => {
    if (error instanceof UnverifiedProcessTerminationError) throw new McpStageError("disconnected", error);
    throw error;
  });
  return { ...owner, ready: Promise.resolve() };
}

export class OwnedMcpStdioTransport implements Transport {
  onclose?: Transport['onclose'];
  onerror?: Transport['onerror'];
  onmessage?: Transport['onmessage'];
  #buffer = Buffer.alloc(0);
  #used = 0;
  #owner?: Promise<Owner>;
  #closing?: Promise<void>;
  #ended = false;
  constructor(private readonly create: () => Owner | Promise<Owner>) {}
  async start(): Promise<void> {
    if (this.#owner || this.#closing || this.#ended) throw Error('MCP transport already started or closed');
    const owner = await (this.#owner = Promise.resolve(this.create()));
    owner.child.on('error', error => this.onerror?.(error));
    owner.child.stdin.on('error', error => this.onerror?.(error));
    owner.child.stdout.on('error', error => this.onerror?.(error));
    owner.child.stderr.on('error', error => this.onerror?.(error));
    owner.child.stderr.resume();
    owner.child.stdout.on('data', (chunk: Buffer) => {
      if (this.#ended || this.#closing) return;
      let start = 0;
      while (start < chunk.length && !this.#closing) {
        const newline = chunk.indexOf(10, start);
        const end = newline === -1 ? chunk.length : newline;
        const required = this.#used + end - start;
        if (required > MCP_FRAME_BYTES) {
          this.onerror?.(Error("MCP message size limit exceeded"));
          void this.close().catch(error => {
            if (!this.#ended) this.onerror?.(new McpStageError("disconnected", error));
          });
          return;
        }
        if (required > this.#buffer.length) {
          const larger = Buffer.allocUnsafe(Math.min(MCP_FRAME_BYTES, Math.max(4096, required, 2 * this.#buffer.length)));
          this.#buffer.copy(larger, 0, 0, this.#used);
          this.#buffer = larger;
        }
        chunk.copy(this.#buffer, this.#used, start, end);
        this.#used = required;
        if (newline < 0) break;
        const line = this.#buffer.toString('utf8', 0, required);
        this.#used = 0;
        start = end + 1;
        try { this.onmessage?.(deserializeMessage(line)); }
        catch (error) { this.onerror?.(error as Error); }
      }
    });
    owner.child.stdout.resume();
    void owner.closed.then(() => {
      this.#ended = true; this.#buffer = Buffer.alloc(0); this.onclose?.();
    }, error => {
      this.#ended = true;
      this.#buffer = Buffer.alloc(0);
      this.onerror?.(new McpStageError("disconnected", error));
    });
    await owner.ready;
  }
  async send(message: JSONRPCMessage): Promise<void> {
    if (!this.#owner || this.#ended || this.#closing) return Promise.reject(Error('MCP transport is closed'));
    const owner = await this.#owner;
    if (this.#ended || this.#closing) throw Error("MCP transport is closed");
    return new Promise((resolve, reject) => {
      owner.child.stdin.write(serializeMessage(message), error => error ? reject(error) : resolve());
    });
  }
  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    // The default owner escalates the whole tree. Injected owners keep the
    // original signal contract. A deadline never counts as an exit receipt.
    const pending = Promise.resolve().then(async () => {
      const owner = await this.#owner?.catch(error => {
        if (error instanceof McpStageError) throw error;
        return undefined;
      });
      if (!owner) { this.#ended = true; this.onclose?.(); return; }
      if (!this.#ended) owner.child.stdin.end();
      const signal = (name: NodeJS.Signals) => {
        try { owner.child.kill(name); } catch (error) { this.onerror?.(error as Error); }
      };
      const term = setTimeout(owner.terminate ?? (() => signal('SIGTERM')), 2000);
      const kill = owner.terminate ? undefined : setTimeout(() => signal('SIGKILL'), 4000);
      try { await owner.closed; } finally { clearTimeout(term); clearTimeout(kill); }
    });
    this.#closing = waitForMcpClose(pending).finally(() => { this.#buffer = Buffer.alloc(0); });
    return this.#closing;
  }
}
