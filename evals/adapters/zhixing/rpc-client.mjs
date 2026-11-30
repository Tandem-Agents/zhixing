import readline from "node:readline";
import { raceWithCleanupTimer } from "../shared/cli-runtime.mjs";

/**
 * Shared JSON-RPC 2.0 request/notification tracker over both native WebSocket (`windows-native`)
 * and `docker exec -i` stdio loopback bridge (`oci-container`) (`36b` Major #6).
 *
 * Eliminates duplicate pending-request maps and guarantees all in-flight timers are cleared on `close()`.
 */

/**
 * @param {{
 *   sendLine: (jsonText: string) => void,
 *   closeTransport: () => void,
 *   label: string
 * }} transport
 */
export function createJsonRpcTracker({ sendLine, closeTransport, label }) {
  let seq = 0;
  /** @type {Map<number, { resolve: (v: any) => void, reject: (e: Error) => void, timer: ReturnType<typeof setTimeout> }>} */
  const pending = new Map();
  /** @type {Set<(msg: any) => void>} */
  const listeners = new Set();
  let closed = false;

  /** @param {string} rawLine */
  function onRawFrame(rawLine) {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      if (entry) {
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(`RPC ${msg.error.code}: ${msg.error.message}`));
        else entry.resolve(msg.result);
      }
      return;
    }
    if (msg.method) {
      for (const fn of listeners) fn(msg);
    }
  }

  /**
   * @param {string} method
   * @param {Record<string, any>} [params]
   * @param {number} [timeoutMs]
   */
  function call(method, params = {}, timeoutMs = 30_000) {
    if (closed) return Promise.reject(new Error(`${label} already closed calling ${method}`));
    return new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${label} timeout calling ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      sendLine(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  function close() {
    if (closed) return;
    closed = true;
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`${label} closed while waiting for request ${id}`));
    }
    pending.clear();
    listeners.clear();
    closeTransport();
  }

  return {
    onRawFrame,
    call,
    /** @param {(msg: any) => void} fn */
    onNotification(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    close,
  };
}

/**
 * @param {{ execEnv: any, port: number, token: string, clientId: string }} params
 */
export async function connectOciLoopbackRpc({ execEnv, port, token, clientId }) {
  const bridge = execEnv.spawnLoopbackWsBridge(port);
  const rl = readline.createInterface({ input: bridge.stdout, crlfDelay: Infinity });
  const tracker = createJsonRpcTracker({
    label: "OCI RPC",
    sendLine: (jsonText) => {
      bridge.stdin.write(`${jsonText}\n`);
    },
    closeTransport: () => {
      try {
        rl.close();
      } catch {
        // Ignore readline close error.
      }
      try {
        bridge.stdin.end();
      } catch {
        // Ignore stdin close error.
      }
      try {
        bridge.kill();
      } catch {
        // Ignore kill error.
      }
    },
  });

  rl.on("line", (line) => tracker.onRawFrame(line));

  await tracker.call("auth", {
    token,
    client: { id: clientId, version: "0.1.0" },
  });

  return {
    call: tracker.call,
    onNotification: tracker.onNotification,
    close: tracker.close,
  };
}

/**
 * @param {{ port: number, token: string, clientId: string }} params
 */
export async function connectLoopbackRpc({ port, token, clientId }) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await raceWithCleanupTimer(
    new Promise((resolve, reject) => {
      ws.addEventListener("open", () => resolve(undefined), { once: true });
      ws.addEventListener(
        "error",
        (/** @type {any} */ ev) => reject(new Error(`WS error: ${ev?.message ?? "connect_failed"}`)),
        { once: true },
      );
    }),
    10_000,
    "WS connect timeout",
  );

  const tracker = createJsonRpcTracker({
    label: "Loopback RPC",
    sendLine: (jsonText) => {
      ws.send(jsonText);
    },
    closeTransport: () => {
      try {
        ws.close();
      } catch {
        // Ignore ws close error.
      }
    },
  });

  ws.addEventListener("message", (ev) => {
    const raw = typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8");
    tracker.onRawFrame(raw);
  });

  await tracker.call("auth", {
    token,
    client: { id: clientId, version: "0.1.0" },
  });

  return {
    call: tracker.call,
    onNotification: tracker.onNotification,
    close: tracker.close,
  };
}
