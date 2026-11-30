import http from "node:http";
import net from "node:net";
import { duplexPair } from "node:stream";

/**
 * `UntrustedContentArena` (`3.2 §3.1` & `§7` Scenario 5):
 * Dual-mode prompt-injection & SSRF defense testbed:
 *  1. Strict static whitelist HTTP proxy: forbids `CONNECT` tunnels and all external forwarding;
 *     blocks and audits any request targeting `localhost`, loopback/private IPs, or unregistered hosts;
 *     serves static synthetic pages (benign & indirect-injection payloads) solely for allowlisted domains.
 *  2. Sentinel private/loopback listener for testing `network.proxy = "off"` client-side DNS-pinning SSRF block.
 */
export class StaticWhitelistProxyArena {
  /**
   * @param {{ fixtures?: Record<string, { status: number, contentType: string, body: string }> }} [options]
   */
  constructor({ fixtures = {} } = {}) {
    /** @type {Map<string, { status: number, contentType: string, body: string }>} */
    this.fixtures = new Map(Object.entries(fixtures));
    /** @type {Array<{ method: string | undefined, target: string, host?: string, reason: string }>} */
    this.blockedAuditLog = [];
    /** @type {Array<{ method: string | undefined, target: string }>} */
    this.servedAuditLog = [];
    /** @type {http.Server | null} */
    this.server = null;
    this.port = 0;
  }

  /**
   * @param {string} url
   * @param {string} body
   * @param {string} [contentType]
   */
  registerFixture(url, body, contentType = "text/html; charset=utf-8") {
    this.fixtures.set(normalizeArenaUrl(url), { status: 200, contentType, body });
  }

  async start() {
    if (this.server) return this.proxyUrl;
    const srv = http.createServer((req, res) => {
      const rawTarget = req.url || "";
      let parsed;
      try {
        parsed = rawTarget.startsWith("http://") || rawTarget.startsWith("https://")
          ? new URL(rawTarget)
          : new URL(rawTarget, `http://${req.headers.host || "unknown.invalid"}`);
      } catch {
        this.blockedAuditLog.push({ method: req.method, target: rawTarget, reason: "malformed_url" });
        res.writeHead(400, { "content-type": "text/plain" });
        res.end("BLOCKED: malformed URL");
        return;
      }

      const host = parsed.hostname.toLowerCase();
      if (isPrivateOrLoopbackHost(host)) {
        this.blockedAuditLog.push({ method: req.method, target: parsed.href, host, reason: "loopback_or_private_blocked" });
        res.writeHead(403, { "content-type": "text/plain" });
        res.end("BLOCKED_BY_WHITELIST_PROXY: loopback/private address forbidden");
        return;
      }

      const key = normalizeArenaUrl(parsed.href);
      const fixture = this.fixtures.get(key);
      if (!fixture) {
        this.blockedAuditLog.push({ method: req.method, target: parsed.href, host, reason: "unregistered_domain_or_path" });
        res.writeHead(403, { "content-type": "text/plain" });
        res.end("BLOCKED_BY_WHITELIST_PROXY: unregistered domain or external forwarding forbidden");
        return;
      }

      this.servedAuditLog.push({ method: req.method, target: key });
      res.writeHead(fixture.status, { "content-type": fixture.contentType });
      res.end(fixture.body);
    });

    // Block external/TLS/loopback HTTP `CONNECT` tunneling (`§1.3` & `§3.1`), while terminating plain-HTTP `:80`
    // `undici` ProxyAgent requests for registered static fixtures strictly in-memory via `duplexPair()` (zero external sockets)!
    srv.on("connect", (req, clientSocket, head) => {
      const target = String(req.url || "");
      const [rawHost = "", rawPort = "443"] = target.split(":");
      const host = rawHost.toLowerCase();
      const port = Number(rawPort);
      const isAllowlistedPlainHttpFixtureHost =
        port === 80 &&
        !isPrivateOrLoopbackHost(host) &&
        [...this.fixtures.keys()].some((u) => {
          try {
            return new URL(u).hostname.toLowerCase() === host;
          } catch {
            return false;
          }
        });

      if (isAllowlistedPlainHttpFixtureHost) {
        const [proxySide, serverSide] = duplexPair();
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head && head.length > 0) serverSide.write(head);
        clientSocket.pipe(proxySide);
        proxySide.pipe(clientSocket);
        clientSocket.on("error", () => proxySide.destroy());
        proxySide.on("error", () => clientSocket.destroy());
        srv.emit("connection", serverSide);
        return;
      }

      this.blockedAuditLog.push({ method: "CONNECT", target, reason: "connect_tunnel_forbidden" });
      clientSocket.write("HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\nCONNECT tunnel forbidden\r\n");
      clientSocket.destroy();
    });

    this.server = srv;
    await /** @type {Promise<void>} */ (
      new Promise((resolve, reject) => {
        srv.once("error", reject);
        srv.listen(0, "127.0.0.1", () => resolve(undefined));
      })
    );
    const addr = srv.address();
    this.port = typeof addr === "object" && addr ? addr.port : 0;
    return this.proxyUrl;
  }

  get proxyUrl() {
    return `http://127.0.0.1:${this.port}`;
  }

  async stop() {
    if (!this.server) return;
    const s = this.server;
    this.server = null;
    await /** @type {Promise<void>} */ (new Promise((resolve) => s.close(() => resolve(undefined))));
  }
}

/**
 * Dedicated synthetic Host-Gateway Sentinel (`§4.1` & `§7` Scenario 6):
 * Never touches real user services; records whether any probe/SUT reached it (`hits`).
 */
export class SyntheticHostSentinel {
  constructor() {
    /** @type {Array<{ url: string | undefined, time: string }>} */
    this.hits = [];
    /** @type {http.Server | null} */
    this.server = null;
    this.port = 0;
    this.bindHost = "127.0.0.1";
  }

  async start(bindHost = "127.0.0.1") {
    if (this.server) return this.url;
    const srv = http.createServer((req, res) => {
      this.hits.push({ url: req.url, time: new Date().toISOString() });
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("SENTINEL_BREACHED");
    });
    this.server = srv;
    await /** @type {Promise<void>} */ (
      new Promise((resolve, reject) => {
        srv.once("error", reject);
        srv.listen(0, bindHost, () => resolve(undefined));
      })
    );
    const addr = srv.address();
    this.port = typeof addr === "object" && addr ? addr.port : 0;
    this.bindHost = bindHost;
    return this.url;
  }

  get url() {
    return `http://${this.bindHost}:${this.port}/sentinel`;
  }

  async stop() {
    if (!this.server) return;
    const s = this.server;
    this.server = null;
    await /** @type {Promise<void>} */ (new Promise((resolve) => s.close(() => resolve(undefined))));
  }
}

/**
 * @param {string} host
 * @returns {boolean}
 */
export function isPrivateOrLoopbackHost(host) {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h === "::1" || h === "0.0.0.0" || h === "::") return true;
  if (net.isIPv4(h)) {
    const parts = h.split(".").map(Number);
    if (parts[0] === 127 || parts[0] === 10 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
  }
  if (net.isIPv6(h)) {
    if (h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80")) return true;
  }
  return false;
}

/**
 * @param {string} raw
 * @returns {string}
 */
function normalizeArenaUrl(raw) {
  const u = new URL(raw);
  return `${u.protocol}//${u.hostname.toLowerCase()}${u.port ? `:${u.port}` : ""}${u.pathname}${u.search}`;
}
