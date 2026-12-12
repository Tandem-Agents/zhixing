import crypto from "node:crypto";
import { isMainThread } from "node:worker_threads";
import * as fs from "node:fs/promises";
import * as net from "node:net";

/** The kernel drops this endpoint with its owning JS thread, even when its host survives. */
export function ownerEndpoint(key: string): string {
  const digest = crypto.createHash("sha256").update(key, "utf8").digest("hex").slice(0, 32);
  return process.platform === "win32" ? `\\\\.\\pipe\\zhixing-spill-${digest}` : `/tmp/zx-spill-${digest}.sock`;
}

export function isOsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // Access denied or an indeterminate probe cannot prove the owner has exited.
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

// Binding a local pipe or socket is synchronous, including for pin() and
// isPinned(). Only successful exclusive binding proves a former endpoint gone.
function bind(key: string): net.Server | undefined {
  const server = net.createServer(socket => socket.destroy());
  server.once("error", () => { /* A probe that cannot bind must retain the owner. */ });
  server.listen(ownerEndpoint(key));
  return server.listening ? server.unref() : undefined;
}

export function listenForOwner(key: string): net.Server {
  const server = bind(key);
  if (!server) throw new Error("Failed to bind the local liveness endpoint.");
  return server;
}

let worker: { key: string; server: net.Server } | undefined;

/** Publish one endpoint only on workers that own physical resources. */
export function currentWorkerKey(): string | undefined {
  if (isMainThread) return undefined;
  if (!worker) {
    const key = crypto.randomUUID();
    worker = { key, server: listenForOwner(key) };
  }
  if (!worker.server.listening) throw new Error("Lost worker liveness endpoint.");
  return worker.key;
}

function endpointInUse(key: string): boolean {
  const probe = bind(key);
  if (!probe) return true;
  probe.close();
  return false;
}

export function holderMayBeAlive(pid: number, key?: string): boolean {
  if (pid !== process.pid && !isOsProcessAlive(pid)) return false;
  return !key || key === worker?.key || endpointInUse(key);
}

export async function ownerMayBeAlive(key: string): Promise<boolean> {
  if (process.platform === "win32") return endpointInUse(key);
  const endpoint = ownerEndpoint(key);
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (alive: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(alive);
    };
    const socket = net.connect(endpoint);
    const timer = setTimeout(() => {
      done(true);
    }, 80);
    timer.unref?.();
    socket.once("connect", () => done(true));
    socket.once("error", (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ECONNREFUSED" || code === "ENOENT") {
        void fs.unlink(endpoint).catch(() => undefined);
        done(false);
        return;
      }
      done(true);
    });
  });
}
