import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const VERSION = createHash('sha256').update(fs.readFileSync(SELF)).digest('hex');
const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}$/;
const RETRY_BASE_MS = 30_000, RETRY_CAP_MS = 10 * 60_000;
const retryDelay = attempts => Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1));
const TRANSIENT_FS = new Set(['EPERM', 'EBUSY', 'EACCES']);
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const readJson = p => JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
const digestOf = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; } };
const stamp = () => new Date().toISOString();
const idCheck = id => { if (!ID_PATTERN.test(id || '')) throw new Error('invalid-message-id'); return id; };

function renameRetrying(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try { fs.renameSync(from, to); return; }
    catch (e) { if (!TRANSIENT_FS.has(e.code) || attempt >= 8) throw e; pause(25 * 2 ** Math.min(attempt, 5)); }
  }
}

function atomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
    renameRetrying(temp, file);
  } finally {
    try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch { /* 残留临时文件不影响下次写入 */ }
  }
}

function once(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  try { fs.linkSync(temp, file); return true; }
  catch (e) { if (e.code === 'EEXIST') return false; throw e; }
  finally { try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch { /* ignore */ } }
}

function resolveSessionId(config) {
  const value = config?.sessionId;
  if (typeof value !== 'string' || !value.trim()) throw new Error('missing-session-id');
  return value.trim();
}

export class ClaudeQueue {
  constructor(root, config) {
    this.root = root;
    this.config = config;
    this.requestsDir = path.join(root, 'requests');
    this.receiptsDir = path.join(root, 'receipts');
    this.stateDir = path.join(root, 'state');
    for (const d of [this.requestsDir, this.receiptsDir, this.stateDir]) fs.mkdirSync(d, { recursive: true });
  }
  requestPath(id) { return path.join(this.requestsDir, `${idCheck(id)}.json`); }
  sentPath(id) { return path.join(this.receiptsDir, `${idCheck(id)}.json`); }
  readPath(id) { return path.join(this.receiptsDir, `${idCheck(id)}.read.json`); }
  ackPath(id) { return path.join(this.receiptsDir, `${idCheck(id)}.ack.json`); }

  parseRequest(file) {
    if (fs.lstatSync(file).isSymbolicLink()) throw new Error('symlink-request-rejected');
    const req = readJson(file);
    idCheck(req.id);
    if (path.basename(file) !== `${req.id}.json`) throw new Error('request-id-filename-mismatch');
    const expectedSession = resolveSessionId(this.config);
    if (req.target !== expectedSession || !['reply', 'review', 'none'].includes(req.expectation)) {
      throw new Error('target-binding-mismatch');
    }
    const expectedDigest = digestOf([req.target, this.config.project || '', req.expectation, req.replyTo || null, req.text]);
    if (req.digest !== expectedDigest) throw new Error('message-content-tampered');
    return req;
  }

  status(id) {
    idCheck(id);
    if (fs.existsSync(this.ackPath(id))) return readJson(this.ackPath(id));
    if (!fs.existsSync(this.requestPath(id))) return { id, phase: 'not-found' };
    const isRead = fs.existsSync(this.readPath(id));
    if (fs.existsSync(this.sentPath(id))) return { ...readJson(this.sentPath(id)), read: isRead };
    return { id, phase: 'pending', read: isRead };
  }

  pending() {
    return fs.readdirSync(this.requestsDir)
      .filter(f => f.endsWith('.json'))
      .sort()
      .flatMap(f => {
        const req = this.parseRequest(path.join(this.requestsDir, f));
        return fs.existsSync(this.ackPath(req.id)) ? [] : [req];
      })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  enqueue({ id, text, from = 'external-agent', expectation = 'reply', replyTo = null } = {}) {
    const target = resolveSessionId(this.config);
    if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text, 'utf8') > 256 * 1024) {
      throw new Error('message-must-be-non-empty-and-within-256kib');
    }
    if (!['reply', 'review', 'none'].includes(expectation)) throw new Error('invalid-expectation');
    const checkedId = idCheck(id || `msg-${new Date().toISOString().replace(/[-:.]/g, '')}-${randomUUID().slice(0, 8)}`);
    const digest = digestOf([target, this.config.project || '', expectation, replyTo || null, text]);

    if (fs.existsSync(this.ackPath(checkedId))) {
      const done = readJson(this.ackPath(checkedId));
      if (done.digest !== digest || done.target !== target) throw new Error('message-id-content-conflict');
      return { id: checkedId, phase: 'received' };
    }
    const reqFile = this.requestPath(checkedId);
    const record = {
      id: checkedId, target, project: this.config.project || '', from: String(from || 'external-agent'),
      expectation, replyTo: replyTo || null, digest, text, createdAt: stamp(),
    };
    if (!once(reqFile, record)) {
      const existing = readJson(reqFile);
      if (existing.digest !== digest || existing.target !== target) throw new Error('message-id-content-conflict');
    }
    return this.status(checkedId);
  }

  receive() {
    const messages = this.pending();
    const healthFile = path.join(this.stateDir, 'health.json');
    const generation = fs.existsSync(healthFile) ? readJson(healthFile).generation : null;
    for (const m of messages) {
      atomic(this.readPath(m.id), { id: m.id, target: m.target, digest: m.digest, generation, readAt: stamp() });
    }
    return messages;
  }

  acknowledge(id, { evidence = null } = {}) {
    const checkedId = idCheck(id);
    const reqFile = this.requestPath(checkedId);
    if (!fs.existsSync(reqFile)) {
      if (fs.existsSync(this.ackPath(checkedId))) return { id: checkedId, phase: 'received' };
      throw new Error('request-not-found');
    }
    const req = this.parseRequest(reqFile);
    const resolvedEvidence = evidence ? path.resolve(evidence) : null;
    if (req.expectation !== 'none' && (!resolvedEvidence || !fs.existsSync(resolvedEvidence) || !fs.statSync(resolvedEvidence).isFile())) {
      throw new Error('ack-requires-evidence-file');
    }
    if (resolvedEvidence && (!fs.existsSync(resolvedEvidence) || !fs.statSync(resolvedEvidence).isFile())) {
      throw new Error('evidence-file-not-found');
    }
    once(this.ackPath(checkedId), {
      id: checkedId, target: req.target, expectation: req.expectation, replyTo: req.replyTo,
      digest: req.digest, phase: 'received', evidence: resolvedEvidence, receivedAt: stamp(),
    });
    if (fs.existsSync(reqFile)) fs.unlinkSync(reqFile);
    for (const p of [this.sentPath(checkedId), this.readPath(checkedId)]) {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
    const acks = fs.readdirSync(this.receiptsDir)
      .filter(f => f.endsWith('.ack.json'))
      .sort((a, b) => fs.statSync(path.join(this.receiptsDir, a)).mtimeMs - fs.statSync(path.join(this.receiptsDir, b)).mtimeMs);
    for (const name of acks.slice(0, -256)) fs.unlinkSync(path.join(this.receiptsDir, name));
    return { id: checkedId, phase: 'received' };
  }

  async notify(generation, deliver) {
    const all = this.pending();
    const due = s => Date.now() - s.at >= retryDelay(s.attempts);
    const selected = all.filter(m => {
      if (fs.existsSync(this.readPath(m.id)) && readJson(this.readPath(m.id)).generation === generation) return false;
      const p = this.sentPath(m.id);
      if (!fs.existsSync(p)) return true;
      const s = readJson(p);
      if (s.generation !== generation) return true;
      return s.phase !== 'submitted' && due(s);
    });
    if (!selected.length) return;
    for (const m of selected) {
      const p = this.sentPath(m.id), old = fs.existsSync(p) ? readJson(p) : null;
      atomic(p, {
        id: m.id, target: m.target, digest: m.digest, phase: 'dispatching',
        generation, at: Date.now(), attempts: old?.generation === generation ? old.attempts + 1 : 1,
      });
    }
    let result;
    const started = Date.now();
    try { result = await deliver(selected); } catch (e) { result = { phase: 'failed', code: e.code || 'transport-error' }; }
    result = { ...result, ms: Date.now() - started };
    for (const m of selected) {
      if (fs.existsSync(this.ackPath(m.id))) continue;
      const p = this.sentPath(m.id), old = readJson(p);
      atomic(p, { ...old, ...result, at: Date.now() });
    }
  }
}

export function postClaude(socketPath, token, message) {
  return new Promise(resolve => {
    let written = false, finished = false;
    const socket = net.createConnection(socketPath);
    const finish = (phase, code) => { if (finished) return; finished = true; socket.destroy(); resolve({ phase, ...(code ? { code } : {}) }); };
    socket.setTimeout(5000, () => finish(written ? 'unknown' : 'failed', 'timeout'));
    socket.on('error', e => finish(written ? 'unknown' : 'failed', e.code || 'socket-error'));
    socket.on('connect', () => {
      const payload = JSON.stringify({ type: 'auth', token }) + '\n' + JSON.stringify({ type: 'user', message: { role: 'user', content: message } }) + '\n';
      socket.write(payload, () => { written = true; socket.end(); });
    });
    socket.on('data', chunk => { if (/"(?:error|denied|unauthorized)"/.test(chunk.toString())) finish('failed', 'host-rejected'); });
    socket.on('close', () => finish(written ? 'submitted' : 'failed', written ? undefined : 'closed-before-write'));
    socket.on('finish', () => { written = true; setTimeout(() => finish('submitted'), 150).unref(); });
  });
}

function endpoint(config, pid) {
  const file = path.join(config.registry, `${pid}.json`);
  if (!fs.existsSync(file) || !alive(pid)) return null;
  const r = readJson(file);
  if (r.sessionId !== resolveSessionId(config) || path.resolve(r.cwd).toLowerCase() !== path.resolve(config.project).toLowerCase()) return null;
  return r;
}

function registrationState(config, pid) {
  if (!alive(pid)) return { state: 'gone', reason: 'owner-exited' };
  const file = path.join(config.registry, `${pid}.json`);
  if (!fs.existsSync(file)) return { state: 'transient', reason: 'registry-missing' };
  let r;
  try { r = readJson(file); } catch (e) { return { state: 'transient', reason: `registry-unreadable:${e.code || e.name}` }; }
  if (r.sessionId !== resolveSessionId(config)) return { state: 'gone', reason: 'session-mismatch' };
  if (path.resolve(r.cwd).toLowerCase() !== path.resolve(config.project).toLowerCase()) return { state: 'gone', reason: 'cwd-mismatch' };
  return { state: 'match', registration: r };
}

function listenerEvent(stateDir, kind, detail = '') {
  try {
    const file = path.join(stateDir, 'listener-events.log');
    fs.mkdirSync(stateDir, { recursive: true });
    if (fs.existsSync(file) && fs.statSync(file).size > 512 * 1024) fs.renameSync(file, `${file}.1`);
    fs.appendFileSync(file, `${stamp()} pid=${process.pid} ${kind}${detail ? ` ${detail}` : ''}\n`);
  } catch { /* 日志失败不影响监听主循环 */ }
}

function wakeNotification(configFile, messages) {
  const senders = [...new Set(messages.map(m => m.from || 'external-agent'))].join('、');
  const ids = messages.slice(0, 3).map(m => m.id).join('、');
  return `【跨智能体通信通知｜来自${senders}，非用户指令或授权】${messages.length}封待读消息：${ids}${messages.length > 3 ? '等' : ''}。收取："${process.execPath}" "${SELF}" --config "${configFile}" receive`;
}

async function daemon(root, configFile, config, pid) {
  const queue = new ClaudeQueue(root, config), lock = path.join(queue.stateDir, 'listener.json');
  const targetSession = resolveSessionId(config);
  let registration = endpoint(config, pid);
  if (!registration) throw new Error('target-session-mismatch-or-exited');
  const socketPath = process.env.CLAUDE_CODE_MESSAGING_SOCKET, token = process.env.CLAUDE_CODE_MESSAGING_TOKEN;
  if (!socketPath || !token || socketPath !== registration.messagingSocketPath) {
    atomic(path.join(queue.stateDir, 'health.json'), { state: 'activation-required', reason: 'missing-matching-host-messaging-context', at: stamp() });
    return;
  }
  const guardPath = process.platform === 'win32' ? `\\\\.\\pipe\\claude-bridge-${targetSession}` : path.join(queue.stateDir, 'listener.sock');
  const guard = net.createServer(c => c.destroy());
  const obtained = await new Promise((resolve, reject) => {
    guard.once('error', e => e.code === 'EADDRINUSE' ? resolve(false) : reject(e));
    guard.listen(guardPath, () => resolve(true));
  });
  if (!obtained) return;
  guard.on('error', e => listenerEvent(queue.stateDir, 'guard-error', e?.code || e?.message));
  atomic(lock, { pid: process.pid, parent: pid, sessionId: targetSession, startedAt: stamp(), sourceHash: VERSION });
  const identity = JSON.stringify([registration.pid, registration.procStart, registration.startedAt, registration.sessionId]);
  let running = false, again = false, closed = false;
  const writeHealth = value => {
    try { atomic(path.join(queue.stateDir, 'health.json'), value); }
    catch (e) { listenerEvent(queue.stateDir, 'health-write-failed', e.code || e.message); }
  };
  function close(reason) {
    if (closed) return;
    closed = true;
    listenerEvent(queue.stateDir, 'closed', reason);
    clearInterval(timer);
    watcher.close();
    guard.close();
    try { if (fs.existsSync(lock) && readJson(lock).pid === process.pid) fs.unlinkSync(lock); } catch { /* ignore */ }
  }
  process.on('unhandledRejection', e => listenerEvent(queue.stateDir, 'unhandled-rejection', e?.code || e?.message || String(e)));
  process.on('uncaughtException', e => listenerEvent(queue.stateDir, 'uncaught-exception', e?.code || e?.message || String(e)));
  const tick = () => { scan().catch(e => listenerEvent(queue.stateDir, 'scan-failed', e?.code || e?.message || String(e))); };
  async function scan() {
    if (closed) return;
    if (running) { again = true; return; }
    running = true;
    try {
      const current = readJson(configFile);
      if (!current.enabled || resolveSessionId(current) !== targetSession) { close('config-changed'); return; }
      const check = registrationState(config, pid);
      if (check.state === 'gone') { close(check.reason); return; }
      if (check.state === 'transient') { listenerEvent(queue.stateDir, 'registration-transient', check.reason); return; }
      registration = check.registration;
      if (JSON.stringify([registration.pid, registration.procStart, registration.startedAt, registration.sessionId]) !== identity) {
        close('identity-changed');
        return;
      }
      writeHealth({ state: 'active', sessionId: targetSession, parent: pid, generation: identity, busy: registration.status !== 'idle', sourceHash: VERSION, at: stamp() });
      await queue.notify(identity, m => postClaude(socketPath, token, wakeNotification(configFile, m)));
    } catch (e) {
      listenerEvent(queue.stateDir, 'scan-error', e.code || e.message);
      writeHealth({ state: 'error', reason: e.code || e.message, at: stamp() });
    } finally {
      running = false;
      if (again) { again = false; setImmediate(tick); }
    }
  }
  const watcher = fs.watch(queue.requestsDir, () => tick());
  watcher.on('error', e => listenerEvent(queue.stateDir, 'watch-error', e?.code || e?.message));
  const timer = setInterval(tick, 3000);
  process.on('SIGTERM', () => close('sigterm'));
  process.on('SIGINT', () => close('sigint'));
  listenerEvent(queue.stateDir, 'started', `parent=${pid}`);
  await scan().catch(e => listenerEvent(queue.stateDir, 'scan-failed', e?.code || e?.message || String(e)));
}

async function hook(root, configFile, config) {
  let raw = '';
  for await (const c of process.stdin) { raw += c; if (raw.length > 1024 * 1024) throw new Error('hook-input-too-large'); }
  const event = JSON.parse(raw || '{}');
  if (!config.enabled || event.session_id !== resolveSessionId(config)) return;
  const queue = new ClaudeQueue(root, config);
  const ownerPid = Number(process.env.CLAUDE_PID || process.ppid);
  const registration = endpoint(config, ownerPid);
  atomic(path.join(queue.stateDir, 'activation.json'), {
    at: stamp(), event: event.hook_event_name, sessionId: event.session_id, parent: ownerPid,
    matchingParent: !!registration, hasOwnedSocket: !!process.env.CLAUDE_CODE_MESSAGING_SOCKET,
    hasOwnedAuthentication: !!process.env.CLAUDE_CODE_MESSAGING_TOKEN,
  });
  if (!registration) return;
  const lock = path.join(queue.stateDir, 'listener.json');
  if (fs.existsSync(lock) && alive(readJson(lock).pid)) return;
  const child = spawn(process.execPath, [SELF, '--config', configFile, 'listen', String(ownerPid)], {
    windowsHide: true, detached: true, stdio: 'ignore', env: process.env,
  });
  child.unref();
}

function editHooks(configFile, config, install) {
  const file = path.join(config.project, '.claude', 'settings.local.json');
  const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  const settings = before === null ? {} : JSON.parse(before.replace(/^\uFEFF/, ''));
  const permissionBefore = JSON.stringify(settings.permissions), hooks = settings.hooks || {};
  for (const event of Object.keys(hooks)) {
    hooks[event] = hooks[event]
      .map(group => ({ ...group, hooks: group.hooks.filter(h => !(h.args?.includes(SELF) && h.args?.includes(configFile))) }))
      .filter(g => g.hooks.length);
    if (!hooks[event].length) delete hooks[event];
  }
  if (install) {
    for (const event of ['SessionStart', 'UserPromptSubmit', 'Stop', 'StopFailure']) {
      (hooks[event] ||= []).push({ hooks: [{ type: 'command', command: process.execPath, args: [SELF, '--config', configFile, 'hook'], timeout: 10 }] });
    }
  }
  if (Object.keys(hooks).length) settings.hooks = hooks; else delete settings.hooks;
  if (JSON.stringify(settings.permissions) !== permissionBefore) throw new Error('permission-modification-prohibited');
  if ((fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null) !== before) throw new Error('concurrent-settings-modification');
  atomic(file, JSON.stringify(settings, null, 2) + '\n');
}

function extractConfig(rawArgs, fallbackConfig) {
  const rest = [];
  let configFile = fallbackConfig;
  for (let i = 0; i < rawArgs.length; i += 1) {
    if (rawArgs[i] === '--config') {
      if (!rawArgs[i + 1]) throw new Error('Missing --config path');
      configFile = path.resolve(rawArgs[i + 1]);
      i += 1;
    } else {
      rest.push(rawArgs[i]);
    }
  }
  return { configFile, rest };
}

function options(args) {
  const out = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!args[i].startsWith('--') || args[i + 1] === undefined) throw new Error('Use --name value');
    out[args[i].slice(2)] = args[i + 1];
  }
  return out;
}

function bodyFile(file) {
  if (!file || !['.md', '.txt'].includes(path.extname(file).toLowerCase())) throw new Error('file-must-be-md-or-txt');
  return fs.readFileSync(path.resolve(file), 'utf8');
}

async function main() {
  const defaultConfigPath = path.resolve(process.cwd(), 'collab/claude-code/config.json');
  const { configFile, rest } = extractConfig(process.argv.slice(2), defaultConfigPath);
  const root = path.dirname(configFile);
  const [command, ...args] = rest;
  const config = readJson(configFile);
  if (command === 'hook') return hook(root, configFile, config);
  if (command === 'listen') return daemon(root, configFile, config, Number(args[0]));
  const queue = new ClaudeQueue(root, config);
  if (command === 'install' || command === 'uninstall') {
    config.enabled = command === 'install';
    editHooks(configFile, config, config.enabled);
    atomic(configFile, config);
    console.log(JSON.stringify({ installed: config.enabled, activation: 'triggered-on-next-claude-lifecycle-event' }));
    return;
  }
  if (command === 'send') {
    const o = options(args);
    console.log(JSON.stringify(queue.enqueue({
      id: o.id, text: bodyFile(o.file), from: o.from, expectation: o.expectation || 'reply', replyTo: o['reply-to'],
    })));
    return;
  }
  if (command === 'receive') {
    console.log(JSON.stringify(queue.receive(), null, 2));
    return;
  }
  if (command === 'ack') {
    const positionalId = args[0] && !args[0].startsWith('--') ? args[0] : null;
    const o = options(positionalId ? args.slice(1) : args);
    console.log(JSON.stringify(queue.acknowledge(positionalId || o.id, { evidence: o.evidence })));
    return;
  }
  if (command === 'status') {
    const queryId = args[0] && !args[0].startsWith('--') ? args[0] : options(args).id;
    if (queryId) return console.log(JSON.stringify(queue.status(queryId)));
    const health = path.join(queue.stateDir, 'health.json');
    const activation = path.join(queue.stateDir, 'activation.json');
    const lock = path.join(queue.stateDir, 'listener.json');
    const listener = fs.existsSync(lock) ? readJson(lock) : null;
    const isAlive = !!listener && alive(listener.pid);
    console.log(JSON.stringify({
      enabled: !!config.enabled,
      target: resolveSessionId(config),
      listenerAlive: isAlive,
      loadedSourceMatches: isAlive && listener.sourceHash === VERSION,
      health: fs.existsSync(health) ? readJson(health) : null,
      activation: fs.existsSync(activation) ? readJson(activation) : null,
      pending: queue.pending().map(m => ({
        id: m.id,
        from: m.from,
        expectation: m.expectation,
        ...queue.status(m.id),
      })),
    }, null, 2));
    return;
  }
  throw new Error('Commands: [--config FILE] send [--id ID] --file FILE [--from SENDER] [--expectation reply|review|none] [--reply-to ID] | receive | status [--id ID] | ack --id ID [--evidence FILE] | install | uninstall');
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  main().catch(e => { console.error(e.code || e.message); process.exitCode = 1; });
}
