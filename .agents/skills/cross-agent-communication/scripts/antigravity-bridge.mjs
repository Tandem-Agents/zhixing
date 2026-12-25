import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const selfPath = fileURLToPath(import.meta.url);
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}$/;
const TRANSIENT_FS = new Set(['EPERM', 'EBUSY', 'EACCES']);
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const read = p => JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
const now = () => new Date().toISOString();
const scriptSha256 = () => createHash('sha256').update(fs.readFileSync(selfPath)).digest('hex');

function idCheck(id) { if (!idPattern.test(id || '')) throw new Error('invalid-message-id'); return id; }
function renameRetrying(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try { fs.renameSync(from, to); return; }
    catch (e) { if (!TRANSIENT_FS.has(e.code) || attempt >= 8) throw e; pause(25 * 2 ** Math.min(attempt, 5)); }
  }
}
function atomic(p, value) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const temp = `${p}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
    renameRetrying(temp, p);
  } finally {
    try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch { /* 残留临时文件不影响下次写入 */ }
  }
}
function once(p, value) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const temp = `${p}.${randomUUID()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  try { fs.linkSync(temp, p); return true; }
  catch (e) { if (e.code === 'EEXIST') return false; throw e; }
  finally { try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch { /* ignore */ } }
}
function layout(root) {
  for (const d of ['requests', 'receipts']) fs.mkdirSync(path.join(root, d), { recursive: true });
}
function receiptPath(root, id) { return path.join(root, 'receipts', idCheck(id) + '.json'); }
function resultPath(root, id) { return path.join(root, 'receipts', idCheck(id) + '.result.json'); }
function acknowledgementPath(root, id) { return path.join(root, 'receipts', idCheck(id) + '.ack.json'); }

export function targetMap(config) {
  const out = {};
  for (const [alias, entry] of Object.entries(config.targets || {})) {
    const conversationId = typeof entry === 'string' ? entry : entry?.conversationId;
    if (typeof conversationId === 'string' && conversationId.trim()) out[alias] = conversationId.trim();
  }
  return out;
}

export function resolveTarget(config, to) {
  const targets = targetMap(config);
  const defaultId = typeof config.conversationId === 'string' && config.conversationId.trim() ? config.conversationId.trim() : null;
  const allowedIds = new Set([...(defaultId ? [defaultId] : []), ...Object.values(targets)]);
  if (to === undefined) {
    if (!defaultId) throw new Error('unknown-target');
    return defaultId;
  }
  if (typeof to !== 'string' || !to.trim()) throw new Error('unknown-target');
  const key = to.trim();
  if (Object.hasOwn(targets, key)) return targets[key];
  if (allowedIds.has(key)) return key;
  throw new Error('unknown-target');
}

export function probeProcess(pid, killFn = process.kill) {
  if (!Number.isInteger(pid) || pid <= 0) return { processState: 'dead', processAlive: false };
  try {
    killFn(pid, 0);
    return { processState: 'alive', processAlive: true };
  } catch (error) {
    if (error?.code === 'ESRCH') return { processState: 'dead', processAlive: false, probeCode: 'ESRCH' };
    return {
      processState: 'unknown',
      processAlive: null,
      probeCode: typeof error?.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? error.code : 'UNKNOWN',
    };
  }
}

export function status(root, id) {
  for (const p of [acknowledgementPath(root, id), resultPath(root, id)]) {
    if (fs.existsSync(p)) return read(p);
  }
  const p = receiptPath(root, id);
  if (fs.existsSync(p)) return read(p);
  return { id, phase: fs.existsSync(path.join(root, 'requests', id + '.json')) ? 'pending' : 'not-found' };
}

export function enqueue(root, config, id, text, to) {
  idCheck(id); layout(root);
  const target = resolveTarget(config, to);
  if (typeof text !== 'string' || !text.trim() || text.length > 8000) throw new Error('message-must-be-1-to-8000-characters');
  const digest = createHash('sha256').update(JSON.stringify([target, config.projectId, text])).digest('hex');
  const previous = status(root, id);
  if (previous.phase !== 'not-found' && previous.phase !== 'pending') {
    if (previous.digest !== digest) throw new Error('message-id-content-conflict');
    return previous;
  }
  const p = path.join(root, 'requests', id + '.json');
  const request = { id, target, projectId: config.projectId, digest, text, createdAt: now() };
  if (!once(p, request)) {
    const existing = read(p);
    if (existing.digest !== digest || existing.target !== target) throw new Error('message-id-content-conflict');
  }
  return status(root, id);
}

export function failureDetails(error) {
  // Persist only allowlisted error classifications, never raw output, message text, or secrets.
  const output = String(error.stderr ?? '') + '\n' + String(error.stdout ?? '');
  const rpcCode = /\bcode = (Canceled|Unknown|InvalidArgument|DeadlineExceeded|NotFound|AlreadyExists|PermissionDenied|ResourceExhausted|FailedPrecondition|Aborted|OutOfRange|Unimplemented|Internal|Unavailable|DataLoss|Unauthenticated)\b/.exec(output)?.[1];
  const categories = Object.entries({
    'connection-refused': /connection refused|actively refused|ECONNREFUSED/i,
    'connection-reset': /connection reset|ECONNRESET/i,
    'missing-host-context': /ANTIGRAVITY_LS_ADDRESS/i,
    'argument-error': /unknown flag|flag provided but not defined|too many arguments|expected .*arguments/i,
    'target-unavailable': /conversation (not found|does not exist)|conversation.*not.*(loaded|active|running)/i,
    'permission-denied': /permission denied|unauthenticated|unauthorized/i,
    'resource-exhausted': /resource exhausted|quota|rate limit/i,
  }).filter(([, pattern]) => pattern.test(output)).map(([name]) => name);
  return {
    ...(Number.isInteger(error.code) ? { exitCode: error.code } : {}),
    ...(rpcCode ? { rpcCode } : {}),
    ...(error.killed ? { killed: true } : {}),
    categories,
  };
}

export async function consume(root, configOrLoader, invoke = nativeInvoke, canConsume = () => true) {
  layout(root);
  const activeConfig = typeof configOrLoader === 'function' ? configOrLoader() : configOrLoader;
  const defaultId = typeof activeConfig.conversationId === 'string' && activeConfig.conversationId.trim() ? [activeConfig.conversationId.trim()] : [];
  const allowedTargets = new Set([...defaultId, ...Object.values(targetMap(activeConfig))]);
  for (const file of fs.readdirSync(path.join(root, 'requests')).filter(f => f.endsWith('.json')).sort()) {
    if (!canConsume()) return;
    const id = file.slice(0, -5); idCheck(id);
    let request;
    try {
      request = read(path.join(root, 'requests', file));
    } catch (error) {
      if (error?.code === 'ENOENT' && fs.existsSync(acknowledgementPath(root, id))) continue;
      throw error;
    }
    const dest = receiptPath(root, id);
    const initial = { id, target: request.target, digest: request.digest, phase: 'dispatching', startedAt: now() };
    if (!once(dest, initial)) continue;
    const expectedDigest = typeof request.target === 'string' && typeof request.text === 'string'
      ? createHash('sha256').update(JSON.stringify([request.target, activeConfig.projectId, request.text])).digest('hex')
      : '';
    if (request.id !== id || request.projectId !== activeConfig.projectId || !allowedTargets.has(request.target) || request.digest !== expectedDigest) {
      once(resultPath(root, id), { ...initial, phase: 'failed', code: 'target-binding-mismatch', finishedAt: now() });
      continue;
    }
    let result;
    try {
      await invoke({ ...activeConfig, conversationId: request.target }, request.text, request.target);
      result = { ...initial, phase: 'submitted', finishedAt: now() };
    } catch (error) {
      result = {
        ...initial,
        phase: error.code === 'ENOENT' ? 'failed' : 'unknown',
        code: error.code === 'ENOENT' ? 'native-entry-missing' : 'native-call-incomplete',
        failure: failureDetails(error),
        finishedAt: now(),
      };
    }
    once(resultPath(root, id), result);
  }
}

export function acknowledge(root, id, evidenceFile) {
  const checkedId = idCheck(id);
  if (!evidenceFile || !fs.existsSync(path.resolve(evidenceFile)) || !fs.statSync(path.resolve(evidenceFile)).isFile()) {
    throw new Error('ack requires actual-read evidence');
  }
  const result = status(root, checkedId);
  if (!['submitted', 'unknown', 'dispatching', 'received'].includes(result.phase)) {
    throw new Error('No submission to acknowledge');
  }
  once(acknowledgementPath(root, checkedId), { ...result, phase: 'received', evidence: path.resolve(evidenceFile), receivedAt: now() });
  const p = path.join(root, 'requests', checkedId + '.json');
  if (fs.existsSync(p)) fs.unlinkSync(p);
  return { id: checkedId, phase: 'received' };
}

async function nativeInvoke(config, text, targetConversationId = config.conversationId) {
  await run(config.nativeExecutable, ['agentapi', 'send-message', targetConversationId, text], {
    windowsHide: true, timeout: 45000, maxBuffer: 256 * 1024,
  });
}

async function listen(root, configFile, initialConfig) {
  if (!process.env.ANTIGRAVITY_LS_ADDRESS) throw new Error('activation-required: launch through the Antigravity Sidecar');
  layout(root);
  const lockedProjectId = initialConfig.projectId;
  const loadActiveConfig = () => {
    const fresh = read(configFile);
    if (fresh.projectId !== lockedProjectId) throw new Error('project-binding-changed');
    return fresh;
  };
  const hostPid = process.ppid;
  const hostAlive = () => {
    try { process.kill(hostPid, 0); return true; }
    catch (error) { if (error.code === 'ESRCH') return false; throw error; }
  };
  let running = false, requested = false;
  const pump = async () => {
    requested = true; if (running) return; running = true;
    try { while (requested) { requested = false; await consume(root, loadActiveConfig, nativeInvoke, hostAlive); } }
    finally { running = false; }
  };
  const trigger = () => {
    void pump().catch(error => atomic(path.join(root, 'worker-error.json'), {
      at: now(),
      code: 'request-processing-failed',
      ...(typeof error.code === 'string' && /^[A-Z_]+$/.test(error.code) ? { filesystemCode: error.code } : {}),
    }));
  };
  const watcher = fs.watch(path.join(root, 'requests'), trigger);
  const hostWatch = setInterval(() => { if (!hostAlive()) { watcher.close(); process.exit(0); } }, 1000);
  hostWatch.unref();
  atomic(path.join(root, 'ready.json'), {
    pid: process.pid,
    target: initialConfig.conversationId,
    targets: targetMap(initialConfig),
    projectId: lockedProjectId,
    hostPid,
    startedAt: now(),
    nativeContext: true,
    scriptSha256: scriptSha256(),
  });
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { clearInterval(hostWatch); watcher.close(); process.exit(0); });
  await pump();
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
  const parsed = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!args[i].startsWith('--') || args[i + 1] === undefined) throw new Error('Use --name value');
    parsed[args[i].slice(2)] = args[i + 1];
  }
  return parsed;
}

async function main() {
  const defaultConfigPath = path.resolve(process.cwd(), 'collab/antigravity/config.json');
  const { configFile, rest } = extractConfig(process.argv.slice(2), defaultConfigPath);
  const base = path.dirname(configFile);
  const [command, ...args] = rest;
  const config = read(configFile);
  if (command === 'listen') return listen(base, configFile, config);
  if (command === 'send') {
    const opt = options(args);
    if (!opt.file || !opt.id) throw new Error('send --id MESSAGE_ID [--to TARGET] --file MESSAGE.md');
    console.log(JSON.stringify(enqueue(base, config, opt.id, fs.readFileSync(path.resolve(opt.file), 'utf8'), opt.to)));
  } else if (command === 'status') {
    const queryId = args[0] && !args[0].startsWith('--') ? args[0] : options(args).id;
    if (queryId) return console.log(JSON.stringify(status(base, queryId)));
    const p = path.join(base, 'ready.json');
    const ready = fs.existsSync(p) ? read(p) : null;
    const probe = ready ? probeProcess(ready.pid) : { processState: 'dead', processAlive: false };
    console.log(JSON.stringify({
      target: config.conversationId || null,
      targets: targetMap(config),
      sidecarId: config.sidecarId || null,
      listenerAlive: probe.processAlive === true,
      loadedSourceMatches: probe.processAlive === true && ready?.scriptSha256 === scriptSha256(),
      ...probe,
      ready,
    }));
  } else if (command === 'ack') {
    const positionalId = args[0] && !args[0].startsWith('--') ? args[0] : null;
    const opt = options(positionalId ? args.slice(1) : args);
    console.log(JSON.stringify(acknowledge(base, positionalId || opt.id, opt.evidence)));
  } else {
    throw new Error('Commands: [--config FILE] send --id ID [--to TARGET] --file FILE | status [--id ID] | ack --id ID --evidence FILE | listen');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === selfPath) {
  main().catch(e => { console.error(e.message); process.exitCode = 1; });
}
