import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { MCP_FRAME_BYTES, OwnedMcpStdioTransport, startStdioProcess } from '../owned-stdio.js';

afterEach(() => vi.useRealTimers());
function fixture() {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() });
  let end!: () => void, unknown!: (error: Error) => void;
  const closed = new Promise<void>((resolve, reject) => { end = resolve; unknown = reject; });
  const transport = new OwnedMcpStdioTransport(() => ({ child, ready: Promise.resolve(), closed }));
  return { child, transport, end, unknown, cleanup: () => { child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy(); } };
}

it('keeps SDK framing and waits for actual completion after TERM/KILL', async () => {
  vi.useFakeTimers(); const f = fixture();
  const onclose = vi.fn(), onmessage = vi.fn(); f.transport.onclose = onclose; f.transport.onmessage = onmessage;
  await f.transport.start();
  f.child.stdout.write('{"jsonrpc":"2.0","method":"synthetic'); f.child.stdout.write('"}\n');
  expect(onmessage).toHaveBeenCalledWith({ jsonrpc: '2.0', method: 'synthetic' });
  let settled = false; const closing = f.transport.close().then(() => { settled = true; });
  expect(f.transport.close()).not.toBeUndefined();
  await vi.advanceTimersByTimeAsync(4001);
  expect(f.child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
  expect(settled).toBe(false); expect(onclose).not.toHaveBeenCalled();
  f.end(); await closing; expect(onclose).toHaveBeenCalledTimes(1); f.cleanup();
});

it('does not report normal close for an unknown owner completion', async () => {
  const f = fixture(), onclose = vi.fn(), onerror = vi.fn();
  f.transport.onclose = onclose; f.transport.onerror = onerror; await f.transport.start();
  const closing = f.transport.close(); const rejection = expect(closing).rejects.toThrow('synthetic-unknown');
  expect(f.transport.close()).toBe(closing);
  f.unknown(Error('synthetic-unknown')); await rejection;
  expect(onclose).not.toHaveBeenCalled(); expect(onerror).toHaveBeenCalledTimes(1); f.cleanup();
});

it("bounds a missing owner receipt and only reports a later verified exit", async () => {
  vi.useFakeTimers();
  const f = fixture(), closed = vi.fn();
  f.transport.onclose = closed;
  await f.transport.start();
  const rejected = expect(f.transport.close()).rejects.toThrow("unconfirmed");
  await vi.advanceTimersByTimeAsync(6100);
  await rejected;
  expect(closed).not.toHaveBeenCalled();
  f.end();
  await Promise.resolve();
  expect(closed).toHaveBeenCalledOnce();
  f.cleanup();
});

it.each(["natural", "descendant", "hanging"])("owns default stdio through %s exit", async mode => {
  const script = `
    const input = require("node:readline").createInterface({ input: process.stdin });
    const sub = process.argv[1] === "descendant" && require("node:child_process").spawn(
      process.execPath, ["-e", "setTimeout(() => {}, 12000)"], { stdio: ["ignore", "inherit", "inherit"], windowsHide: true });
    if (sub) sub.unref();
    input.once("line", line => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "pong",
      params: { received: JSON.parse(line).params, pid: process.pid, sub: sub?.pid } }) + "\\n"));
    input.once("close", () => { if (process.argv[1] !== "hanging") process.exit(0); });
    setTimeout(() => process.exit(4), 12000);
  `;
  const env = { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP };
  const owner = await startStdioProcess(process.execPath, ["-e", script, mode], env);
  const transport = new OwnedMcpStdioTransport(() => owner);
  const received = new Promise<Record<string, unknown>>((resolve, reject) => {
    transport.onmessage = message => { if ("params" in message) resolve(message.params as Record<string, unknown>); };
    transport.onerror = reject;
  });
  const params = { text: "测试 KILL" };
  let reply: Record<string, unknown>;
  try {
    await transport.start();
    await transport.send({ jsonrpc: "2.0", method: "ping", params });
    reply = await received;
  } finally {
    await transport.close();
  }
  expect(reply.received).toEqual(params);
  expect(await owner.closed).toMatchObject({ proof: {
    rootPid: reply.pid, rootExited: true, descendantsExited: true, pipesClosed: true, writerStopped: true,
    ...(process.platform === "win32" && { jobObjectBound: true, suspendedSpawn: true, activeProcessesRemaining: 0 }),
  } });
  if (mode === "descendant") expect(() => process.kill(Number(reply.sub), 0)).toThrow();
}, 15_000);

it("bounds an unterminated frame before parsing without limiting aggregate valid events", async () => {
  const f = fixture(), onmessage = vi.fn(), onerror = vi.fn();
  f.transport.onmessage = onmessage;
  f.transport.onerror = onerror;
  await f.transport.start();
  const line = JSON.stringify({ jsonrpc: "2.0", method: "event", params: { text: "三".repeat(200000) } }) + "\n";
  const input = Buffer.from(line.repeat(2));
  f.child.stdout.write(input.subarray(0, 101));
  f.child.stdout.write(input.subarray(101));
  expect(onmessage).toHaveBeenCalledTimes(2);
  const chunk = Buffer.alloc(64 * 1024, 65);
  for (let n = 0; n < MCP_FRAME_BYTES; n += chunk.length) f.child.stdout.write(chunk);
  expect(onerror).not.toHaveBeenCalled();
  f.child.stdout.write(Buffer.from("a"));
  f.child.stdout.write(Buffer.from("\n" + line));
  expect(onerror).toHaveBeenCalledOnce();
  expect(onmessage).toHaveBeenCalledTimes(2);
  f.end();
  await f.transport.close();
  f.cleanup();
});
