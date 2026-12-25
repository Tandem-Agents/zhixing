import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  acknowledge,
  consume,
  enqueue,
  failureDetails,
  status,
} from '../scripts/antigravity-bridge.mjs';

function makeRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-bridge-test-'));
  t.after(() => {
    const resolved = fs.realpathSync(root);
    assert.ok(resolved.startsWith(fs.realpathSync(os.tmpdir()) + path.sep));
    fs.rmSync(resolved, { recursive: true });
  });
  return root;
}

const sampleConfig = {
  projectId: 'proj-test',
  sidecarId: 'conversation-receiver',
  conversationId: 'conv-default',
  targets: { secondary: 'conv-secondary' },
};

test('入队幂等与内容冲突拦截；不可变回执按 .ack -> .result -> .json 优先级读取并要求真实证据', async t => {
  const root = makeRoot(t);
  assert.throws(() => enqueue(root, sampleConfig, '../bad', 'hello'), /invalid-message-id/);
  assert.throws(() => enqueue(root, sampleConfig, 'msg-1', '   '), /message-must-be-1-to-8000-characters/);

  const first = enqueue(root, sampleConfig, 'msg-1', '测试消息正文');
  assert.equal(first.phase, 'pending');
  assert.equal(enqueue(root, sampleConfig, 'msg-1', '测试消息正文').phase, 'pending');
  assert.throws(() => enqueue(root, sampleConfig, 'msg-1', '被篡改的正文'), /message-id-content-conflict/);

  const delivered = [];
  await consume(root, sampleConfig, async (_cfg, text, target) => { delivered.push({ target, text }); });
  assert.deepEqual(delivered, [{ target: 'conv-default', text: '测试消息正文' }]);
  assert.equal(status(root, 'msg-1').phase, 'submitted');
  await consume(root, sampleConfig, async () => { assert.fail('must not replay claimed request'); });
  assert.equal(enqueue(root, sampleConfig, 'msg-1', '测试消息正文').phase, 'submitted');

  assert.throws(() => acknowledge(root, 'msg-1', path.join(root, 'missing.md')), /ack requires actual-read evidence/);
  const evidence = path.join(root, 'reply-evidence.md');
  fs.writeFileSync(evidence, '关联回信证据');
  assert.equal(acknowledge(root, 'msg-1', evidence).phase, 'received');
  assert.equal(status(root, 'msg-1').phase, 'received');
  assert.equal(fs.existsSync(path.join(root, 'requests', 'msg-1.json')), false);
});

test('目标绑定失配失败关闭；失去父宿主立即停消费防孤儿进程抢消息；错误分类不落盘原始输出与秘密', async t => {
  const root = makeRoot(t);
  enqueue(root, sampleConfig, 'sec-msg', '发给secondary', 'secondary');
  const rawReq = path.join(root, 'requests', 'sec-msg.json');
  const tampered = JSON.parse(fs.readFileSync(rawReq, 'utf8'));
  tampered.projectId = 'other-project';
  fs.writeFileSync(rawReq, JSON.stringify(tampered));

  let invoked = false;
  await consume(root, sampleConfig, async () => { invoked = true; });
  assert.equal(invoked, false);
  assert.equal(status(root, 'sec-msg').phase, 'failed');
  assert.equal(status(root, 'sec-msg').code, 'target-binding-mismatch');

  enqueue(root, sampleConfig, 'orphan-msg', '父宿主已退出时不消费');
  await consume(root, sampleConfig, async () => { invoked = true; }, () => false);
  assert.equal(invoked, false);
  assert.equal(status(root, 'orphan-msg').phase, 'pending');

  await consume(root, sampleConfig, async () => {
    const err = new Error('rpc failed');
    err.code = 1;
    err.stderr = 'rpc error: code = Unavailable desc = connection refused token=SECRET_VALUE_123';
    throw err;
  });
  const orphanRes = status(root, 'orphan-msg');
  assert.equal(orphanRes.phase, 'unknown');
  assert.equal(orphanRes.code, 'native-call-incomplete');
  assert.equal(orphanRes.failure.rpcCode, 'Unavailable');
  assert.ok(orphanRes.failure.categories.includes('connection-refused'));
  assert.equal(JSON.stringify(orphanRes).includes('SECRET_VALUE_123'), false);
  assert.deepEqual(failureDetails({ stderr: 'missing ANTIGRAVITY_LS_ADDRESS' }).categories, ['missing-host-context']);
});

test('CLI 子进程：任意目录支持 --config 与 cwd 默认配置；缺少宿主上下文时 listen 报 activation-required 且程序目录零写入', async t => {
  const root = makeRoot(t);
  const scriptsCopy = path.join(root, 'global-skill', 'scripts');
  fs.mkdirSync(scriptsCopy, { recursive: true });
  const script = path.join(scriptsCopy, 'antigravity-bridge.mjs');
  fs.copyFileSync(fileURLToPath(new URL('../scripts/antigravity-bridge.mjs', import.meta.url)), script);

  const workspace = path.join(root, 'workspace');
  const configFile = path.join(workspace, 'collab', 'antigravity', 'config.json');
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify(sampleConfig));
  const msgFile = path.join(workspace, 'msg.md');
  fs.writeFileSync(msgFile, '跨目录CLI投递');

  const runCli = (args, cwd = workspace, extraEnv = {}) => new Promise((resolve, reject) => {
    const env = { ...process.env, ...extraEnv };
    delete env.ANTIGRAVITY_LS_ADDRESS;
    const p = spawn(process.execPath, [script, ...args], { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', c => { out += c; });
    p.stderr.on('data', c => { err += c; });
    p.once('error', reject);
    p.once('exit', code => resolve({ code, out, err }));
  });

  // 默认按 process.cwd() 定位 collab/antigravity/config.json，不依赖脚本自身安装目录层级
  const sent = await runCli(['send', '--id', 'cli-1', '--file', msgFile]);
  assert.equal(sent.code, 0);
  assert.equal(JSON.parse(sent.out).phase, 'pending');

  // 从任意临时目录通过 --config 访问同一状态
  const st = await runCli(['status', '--config', configFile, '--id', 'cli-1'], os.tmpdir());
  assert.equal(st.code, 0);
  assert.equal(JSON.parse(st.out).phase, 'pending');

  const health = await runCli(['status', '--config', configFile], os.tmpdir());
  assert.equal(health.code, 0);
  assert.equal(JSON.parse(health.out).listenerAlive, false);
  assert.equal(JSON.parse(health.out).loadedSourceMatches, false);

  // 无宿主 Sidecar 上下文直接 listen 必须失败关闭
  const noHost = await runCli(['listen', '--config', configFile], os.tmpdir());
  assert.equal(noHost.code, 1);
  assert.match(noHost.err, /activation-required/);
  assert.equal(fs.readdirSync(scriptsCopy).length, 1);
});
