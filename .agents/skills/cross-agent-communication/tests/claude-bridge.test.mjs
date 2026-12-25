import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ClaudeQueue, postClaude } from '../scripts/claude-bridge.mjs';

function fixture(t, extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-bridge-test-'));
  t.after(() => {
    const resolved = fs.realpathSync(root);
    assert.ok(resolved.startsWith(fs.realpathSync(os.tmpdir()) + path.sep));
    fs.rmSync(resolved, { recursive: true });
  });
  return new ClaudeQueue(root, { sessionId: 'claude-test-session', project: root, ...extra });
}

test('半写临时文件不被消费；固定会话身份、完整性校验与入队幂等/冲突拦截', t => {
  const q = fixture(t);
  fs.writeFileSync(path.join(q.requestsDir, 'half.json.tmp'), 'incomplete');
  assert.equal(q.pending().length, 0);
  assert.throws(() => q.enqueue({ id: '../bad', text: 'x' }), /invalid-message-id/);

  const a = q.enqueue({ id: 'one', text: '你好，测试', from: 'codex-peer', expectation: 'reply' });
  assert.equal(a.phase, 'pending');
  assert.equal(q.enqueue({ id: 'one', text: '你好，测试', from: 'codex-peer', expectation: 'reply' }).phase, 'pending');
  assert.throws(() => q.enqueue({ id: 'one', text: '篡改正文', expectation: 'reply' }), /message-id-content-conflict/);

  const received = q.receive();
  assert.equal(received.length, 1);
  assert.equal(received[0].text, '你好，测试');
  assert.equal(received[0].from, 'codex-peer');

  // 非 none 期望必须提供真实证据文件才允许 ack
  assert.throws(() => q.acknowledge('one'), /ack-requires-evidence-file/);
  const evidence = path.join(q.root, 'reply.md');
  fs.writeFileSync(evidence, '已回复证据');
  assert.equal(q.acknowledge('one', { evidence }).phase, 'received');
  assert.equal(q.status('one').phase, 'received');
  assert.equal(q.enqueue({ id: 'one', text: '你好，测试', expectation: 'reply' }).phase, 'received');
  assert.throws(() => q.enqueue({ id: 'one', text: '另一封信', expectation: 'reply' }), /message-id-content-conflict/);
});

test('按实际发送顺序收取；篡改文件或错会话身份直接拒绝', async t => {
  const q = fixture(t);
  q.enqueue({ id: 'z-first', text: '先发', expectation: 'none' });
  await new Promise(r => setTimeout(r, 8));
  q.enqueue({ id: 'a-second', text: '后发', expectation: 'none' });
  assert.deepEqual(q.receive().map(m => m.id), ['z-first', 'a-second']);
  assert.equal(q.acknowledge('z-first').phase, 'received');

  const f = q.requestPath('a-second');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('claude-test-session', 'other-session'));
  assert.throws(() => q.pending(), /target-binding-mismatch/);
});

test('每封新信通知一次：旧信未走receive不阻塞新信，退避期内不盲目重投，未知/失败按退避恢复，重开代次补扫', async t => {
  const q = fixture(t);
  fs.writeFileSync(path.join(q.stateDir, 'health.json'), JSON.stringify({ generation: 'g1' }));
  const calls = [];
  q.enqueue({ id: 'first', text: '第一封' });
  await q.notify('g1', async m => { calls.push(m.map(x => x.id)); return { phase: 'submitted' }; });
  q.enqueue({ id: 'second', text: '第二封', expectation: 'none' });
  await q.notify('g1', async m => { calls.push(m.map(x => x.id)); return { phase: 'submitted' }; });
  assert.deepEqual(calls, [['first'], ['second']]);
  await q.notify('g1', async m => { calls.push(m.map(x => x.id)); return { phase: 'submitted' }; });
  assert.deepEqual(calls, [['first'], ['second']]);

  q.receive();
  let g1AfterRead = 0, g2AfterRestart = 0;
  await q.notify('g1', async () => { g1AfterRead++; return { phase: 'submitted' }; });
  assert.equal(g1AfterRead, 0);
  await q.notify('g2', async () => { g2AfterRestart++; return { phase: 'submitted' }; });
  assert.equal(g2AfterRestart, 1);

  q.enqueue({ id: 'retry-1', text: '重试信', expectation: 'none' });
  let attempts = 0;
  await q.notify('g2', async () => { attempts++; return { phase: 'unknown', code: 'timeout' }; });
  await q.notify('g2', async () => { attempts++; return { phase: 'submitted' }; });
  assert.equal(attempts, 1);
  const sentFile = q.sentPath('retry-1');
  const saved = JSON.parse(fs.readFileSync(sentFile, 'utf8'));
  fs.writeFileSync(sentFile, JSON.stringify({ ...saved, at: saved.at - 31_000 }));
  await q.notify('g2', async () => { attempts++; return { phase: 'submitted' }; });
  assert.equal(attempts, 2);
  assert.equal(q.status('retry-1').phase, 'submitted');
});

test('Windows真实命名管道上的帧传输，消息按数据发送，不执行正文', async t => {
  const sock = process.platform === 'win32' ? `\\\\.\\pipe\\claude-bridge-test-${randomUUID()}` : path.join(os.tmpdir(), `claude-${randomUUID()}.sock`);
  let received = '';
  const server = net.createServer(c => { c.on('data', b => { received += b; }); c.on('end', () => c.end()); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(sock, resolve); });
  t.after(() => server.close());
  const result = await postClaude(sock, 'synthetic-test-value', '你好 $(not-a-command)');
  assert.equal(result.phase, 'submitted');
  const frames = received.trim().split('\n').map(JSON.parse);
  assert.equal(frames[0].type, 'auth');
  assert.equal(frames[1].message.content, '你好 $(not-a-command)');
});

test('实际监听进程：忙时投递、未收取时新信照常通知且旧信不重复、注册短暂缺失不崩溃、配置停用退出', async t => {
  const q = fixture(t), registry = path.join(q.root, 'registry');
  fs.mkdirSync(registry, { recursive: true });
  const session = `test-${randomUUID()}`;
  const sock = process.platform === 'win32' ? `\\\\.\\pipe\\claude-host-${randomUUID()}` : path.join(q.root, 'host.sock');
  const config = { sessionId: session, enabled: true, project: q.root, registry };
  q.config = config;
  const scriptPath = fileURLToPath(new URL('../scripts/claude-bridge.mjs', import.meta.url));
  const configPath = path.join(q.root, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(config));
  const record = { pid: process.pid, sessionId: session, cwd: q.root, procStart: 'test-birth', startedAt: 'test-start', messagingSocketPath: sock, status: 'busy' };
  const regFile = path.join(registry, `${process.pid}.json`);
  fs.writeFileSync(regFile, JSON.stringify(record));
  let notifications = 0;
  const server = net.createServer(c => {
    let data = '';
    c.on('data', p => { data += p; });
    c.on('end', () => { notifications += data.split('\n').filter(l => l.includes('"type":"user"')).length; c.end(); });
  });
  await new Promise(r => server.listen(sock, r));
  t.after(() => server.close());
  const child = spawn(process.execPath, [scriptPath, '--config', configPath, 'listen', String(process.pid)], {
    env: { ...process.env, CLAUDE_CODE_MESSAGING_SOCKET: sock, CLAUDE_CODE_MESSAGING_TOKEN: 'synthetic-value' },
    windowsHide: true, stdio: 'ignore',
  });
  t.after(() => child.kill());
  const wait = async (fn, ms = 8000) => {
    const until = Date.now() + ms;
    while (!fn()) { if (Date.now() > until) throw new Error('有界观察超时'); await new Promise(r => setTimeout(r, 30)); }
  };
  await wait(() => fs.existsSync(path.join(q.stateDir, 'listener.json')));
  q.enqueue({ id: 'runtime-one', text: 'first', expectation: 'none' });
  await wait(() => notifications === 1);
  q.enqueue({ id: 'runtime-two', text: 'second', expectation: 'none' });
  await wait(() => notifications === 2);
  fs.unlinkSync(regFile);
  await new Promise(r => setTimeout(r, 3300));
  fs.writeFileSync(regFile, JSON.stringify(record));
  assert.equal(child.exitCode, null, '注册文件短暂缺失后监听不退出');
  assert.deepEqual(q.receive().map(m => m.id), ['runtime-one', 'runtime-two']);
  q.acknowledge('runtime-one');
  q.acknowledge('runtime-two');
  q.enqueue({ id: 'runtime-three', text: 'third', expectation: 'none' });
  await wait(() => notifications === 3);
  config.enabled = false;
  fs.writeFileSync(configPath, JSON.stringify(config));
  await wait(() => child.exitCode !== null);
  assert.equal(child.exitCode, 0);
});

test('全局安装目录零耦合：cwd默认配置与--config均可工作；install/uninstall保留权限与其他hook；hook不记录凭据值', async t => {
  const q = fixture(t);
  const globalSkillDir = path.join(q.root, 'global-skill', 'scripts');
  const workspace = path.join(q.root, 'workspace');
  const registry = path.join(q.root, 'registry');
  fs.mkdirSync(globalSkillDir, { recursive: true });
  fs.mkdirSync(path.join(workspace, 'collab', 'claude-code'), { recursive: true });
  fs.mkdirSync(registry, { recursive: true });

  const script = path.join(globalSkillDir, 'claude-bridge.mjs');
  fs.copyFileSync(fileURLToPath(new URL('../scripts/claude-bridge.mjs', import.meta.url)), script);
  const configPath = path.join(workspace, 'collab', 'claude-code', 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ sessionId: 'claude-ws-session', project: workspace, registry, enabled: false }));
  const msgFile = path.join(workspace, 'hello.md');
  fs.writeFileSync(msgFile, '来自全局脚本目录的消息');

  const runCli = (args, cwd = workspace, input = '', extraEnv = {}) => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [script, ...args], {
      cwd, windowsHide: true, env: { ...process.env, ...extraEnv }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    p.stdout.on('data', c => { out += c; });
    p.stderr.on('data', c => { err += c; });
    p.once('error', reject);
    p.once('exit', code => resolve({ code, out, err }));
    p.stdin.end(input);
  });

  // 默认按 process.cwd() 解析 collab/claude-code/config.json，不依赖脚本自身层级
  const sent = await runCli(['send', '--id', 'ws-1', '--file', msgFile, '--expectation', 'none']);
  assert.equal(sent.code, 0);
  assert.equal(JSON.parse(sent.out).phase, 'pending');

  // install / uninstall 幂等且保留权限与无关 hook
  const settingsFile = path.join(workspace, '.claude', 'settings.local.json');
  assert.equal((await runCli(['install', '--config', configPath], os.tmpdir())).code, 0);
  const initial = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert.equal(initial.hooks.SessionStart.length, 1);
  assert.deepEqual(initial.hooks.Stop[0].hooks[0].args, [script, '--config', configPath, 'hook']);
  const unrelated = { hooks: [{ type: 'command', command: 'unrelated-program' }] };
  initial.permissions = { allow: ['Bash(example)'] };
  initial.hooks.Stop.push(unrelated);
  fs.writeFileSync(settingsFile, JSON.stringify(initial));
  assert.equal((await runCli(['install', '--config', configPath], os.tmpdir())).code, 0);
  assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).hooks.Stop.length, 2);

  // hook 校验原会话身份，且绝不落盘凭据值，不在脚本目录写入运行态
  fs.writeFileSync(path.join(registry, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: 'claude-ws-session', cwd: workspace }));
  fs.writeFileSync(path.join(workspace, 'collab', 'claude-code', 'state', 'listener.json'), JSON.stringify({ pid: process.pid }));
  assert.equal((await runCli(['hook', '--config', configPath], os.tmpdir(), JSON.stringify({ session_id: 'wrong' }))).code, 0);
  assert.equal(fs.existsSync(path.join(workspace, 'collab', 'claude-code', 'state', 'activation.json')), false);

  const hookRes = await runCli(
    ['hook', '--config', configPath],
    os.tmpdir(),
    JSON.stringify({ session_id: 'claude-ws-session', hook_event_name: 'UserPromptSubmit' }),
    { CLAUDE_PID: String(process.pid), CLAUDE_CODE_MESSAGING_SOCKET: 'synthetic-pipe', CLAUDE_CODE_MESSAGING_TOKEN: 'SECRET_TOKEN_999' },
  );
  assert.equal(hookRes.code, 0);
  const actRaw = fs.readFileSync(path.join(workspace, 'collab', 'claude-code', 'state', 'activation.json'), 'utf8');
  assert.equal(actRaw.includes('SECRET_TOKEN_999'), false);
  assert.equal(JSON.parse(actRaw).hasOwnedAuthentication, true);
  assert.equal(fs.readdirSync(globalSkillDir).length, 1);

  const st = JSON.parse((await runCli(['status', '--config', configPath], os.tmpdir())).out);
  assert.equal(st.listenerAlive, true);
  assert.equal(st.loadedSourceMatches, false);

  assert.equal((await runCli(['uninstall', '--config', configPath], os.tmpdir())).code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), { permissions: initial.permissions, hooks: { Stop: [unrelated] } });
});
