'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { createPrerequisites, downloadVerified, installTailscale } = require('../lib/prerequisites');
const { createHub } = require('../hub');
const { defaultConfig } = require('../lib/config');
const tests = [];
const T = (name, fn) => tests.push({ name, fn });
const tick = () => new Promise(resolve => setImmediate(resolve));

async function fixture(fn, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ima-prereq-test-'));
  const state = { ts: false, cf: false, logged: false, downloads: 0, installs: 0, refreshes: 0 };
  const detect = {
    findTailscale: async () => state.ts ? 'mock-tailscale.exe' : null,
    findCloudflared: async () => state.cf || fs.existsSync(path.join(root, 'bin', 'cloudflared.exe')) ? 'mock-cloudflared.exe' : null,
    detectTailscale: async () => ({ installed: state.ts, logged: state.logged }),
    detectAll: async () => ({ tailscale: { installed: state.ts, logged: state.logged }, cloudflared: { installed: state.cf }, ollama: { running: true, models: [{ name: 'mock' }] } })
  };
  const service = createPrerequisites({ platform: 'win32', arch: 'x64', appRoot: root, tmpRoot: root, detect, verifyDelay: 0, verifyAttempts: 1,
    download: async (_, file, progress) => { state.downloads++; progress(50); fs.writeFileSync(file, 'fixture'); },
    installTailscale: async () => { state.installs++; state.ts = true; return {}; },
    onRefresh: async () => { state.refreshes++; }, ...overrides });
  try { await fn({ service, state, detect, root }); }
  finally {
    await service.close();
    const binary = path.join(root, 'bin', 'cloudflared.exe');
    if (fs.existsSync(binary)) fs.unlinkSync(binary);
    if (fs.existsSync(path.join(root, 'bin'))) fs.rmdirSync(path.join(root, 'bin'));
    assert.deepEqual(fs.readdirSync(root), [], 'job temporary files must be removed'); fs.rmdirSync(root);
  }
}

T('安装必须明确确认，只接受已知工具', () => fixture(async ({ service, state }) => {
  for (const input of [null, {}, { tool: 'tailscale' }, { tool: 'tailscale', confirmed: 'true' }, { tool: '__proto__', confirmed: true }, { tool: 'cmd.exe', confirmed: true }]) assert.throws(() => service.startInstall(input));
  assert.equal(state.downloads, 0); assert.equal(service.snapshot().job, null);
}));
T('已有工具直接复用，不下载也不重新安装', () => fixture(async ({ service, state }) => {
  state.ts = state.cf = true;
  for (const tool of ['tailscale', 'cloudflared']) { service.startInstall({ tool, confirmed: true }); await service.wait(); assert.equal(service.snapshot().job.status, 'done'); }
  assert.equal(state.downloads, 0); assert.equal(state.installs, 0);
}));
T('缺少 Tailscale：下载、安装、重新检测，账号仍由用户登录', () => fixture(async ({ service, state }) => {
  service.startInstall({ tool: 'tailscale', confirmed: true }); await service.wait();
  assert.equal(service.snapshot().job.status, 'done'); assert.equal(state.downloads, 1); assert.equal(state.installs, 1); assert.equal(state.refreshes, 1); assert.equal(state.logged, false);
}));
T('cloudflared 安装在应用目录，不启动隧道', () => fixture(async ({ service, state, root }) => {
  service.startInstall({ tool: 'cloudflared', confirmed: true }); await service.wait();
  assert.equal(service.snapshot().job.status, 'done'); assert.equal(state.installs, 0);
  assert.equal(fs.readFileSync(path.join(root, 'bin', 'cloudflared.exe'), 'utf8'), 'fixture');
}));
T('重复点击及安装期间登录被拒绝，完成后可重试', () => fixture(async ({ service }) => {
  service.startInstall({ tool: 'tailscale', confirmed: true });
  assert.throws(() => service.startInstall({ tool: 'tailscale', confirmed: true }), e => e.status === 409);
  assert.throws(() => service.startLogin(), e => e.status === 409);
  await service.wait(); assert.equal(service.busy(), false);
}));
T('下载失败不会执行安装，失败后释放操作锁', () => fixture(async ({ service, state }) => {
  service.startInstall({ tool: 'tailscale', confirmed: true }); await service.wait();
  assert.equal(service.snapshot().job.status, 'error'); assert.equal(state.installs, 0); assert.equal(service.busy(), false);
}, { download: async () => { throw new Error('网络连接失败'); } }));
T('取消系统授权保留可重试状态，不冒充安装成功', () => fixture(async ({ service }) => {
  service.startInstall({ tool: 'tailscale', confirmed: true }); await service.wait();
  assert.equal(service.snapshot().job.status, 'error'); assert.match(service.snapshot().job.message, /取消/);
}, { installTailscale: async () => { throw new Error('已取消系统授权'); } }));
T('需要重启时明确提示，不自动继续配置', () => fixture(async ({ service }) => {
  service.startInstall({ tool: 'tailscale', confirmed: true }); await service.wait();
  assert.equal(service.snapshot().job.status, 'needs_restart'); assert.equal(service.snapshot().job.rebootRequired, true);
}, { installTailscale: async () => ({ rebootRequired: true }) }));
T('安装结果为空或非数字时不冒充成功（ExitCode 丢失场景）', async () => {
  const timeouts = [];
  const runPs = async (_, timeoutMs) => { timeouts.push(timeoutMs); return timeouts.length === 1 ? '{"status":"Valid","subject":"CN=Tailscale, Inc., O=Tailscale, Inc."}' : ''; };
  await assert.rejects(installTailscale('C:\\fixture.msi', runPs), /无法确认/);
  const seq = ['{"status":"Valid","subject":"CN=Tailscale, Inc., O=Tailscale, Inc."}', 'not-a-code'];
  await assert.rejects(installTailscale('C:\\fixture.msi', async () => seq.shift()), /无法确认/);
  assert.ok(timeouts[0] <= 60000, '签名查询应为短超时');
  assert.ok(timeouts[1] >= 10 * 60 * 1000, '安装阶段应为长超时');
});
T('不支持的系统仅提供手动安装，不尝试运行 Windows 安装包', () => fixture(async ({ service }) => {
  assert.equal(service.snapshot().tools.tailscale.autoInstall, false);
  assert.throws(() => service.startInstall({ tool: 'tailscale', confirmed: true }), /不支持/);
}, { platform: 'darwin' }));

T('下载校验阻止篡改文件及重定向到非官方地址', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ima-download-test-'));
  const file = path.join(root, 'payload'); const payload = Buffer.from('official-fixture');
  const pkg = { url: 'https://pkgs.tailscale.com/stable/test.msi', sha256: crypto.createHash('sha256').update(payload).digest('hex') };
  try {
    const progress = [];
    await downloadVerified(pkg, file, p => progress.push(p), undefined, async () => new Response(payload, { headers: { 'content-length': payload.length } }));
    assert.deepEqual(fs.readFileSync(file), payload); assert.ok(progress.length); fs.unlinkSync(file);
    await assert.rejects(downloadVerified(pkg, file, () => {}, undefined, async () => new Response('tampered')), /校验失败/); fs.unlinkSync(file);
    let calls = 0;
    await assert.rejects(downloadVerified(pkg, file, () => {}, undefined, async () => { calls++; return new Response(null, { status: 302, headers: { location: 'https://attacker.example/payload.exe' } }); }), /受信任/);
    assert.equal(calls, 1); assert.equal(fs.existsSync(file), false);
  } finally { if (fs.existsSync(file)) fs.unlinkSync(file); fs.rmdirSync(root); }
});

T('登录保留分段输出的官方链接，成功后重新检测账号状态', async () => {
  let child;
  await fixture(async ({ service, state }) => {
    state.ts = true; service.startLogin(); await tick();
    child.stderr.write('https://attacker.example/a/b\nhttps://login.tail');
    child.stderr.write('scale.com/a/fixture');
    assert.equal(service.snapshot().job.url, 'https://login.tailscale.com/a/fixture');
    assert.equal(service.snapshot().job.status, 'waiting_login');
    state.logged = true; child.emit('close', 0); await service.wait();
    assert.equal(service.snapshot().job.status, 'done'); assert.equal(service.snapshot().job.url, '');
  }, { spawn: (_, args) => {
    assert.deepEqual(args, ['login', '--timeout=5m']); child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => child.emit('close', 1); return child;
  } });
});
T('已登录账号无需再次授权，未安装时不启动登录命令', () => fixture(async ({ service, state }) => {
  service.startLogin(); await service.wait(); assert.equal(service.snapshot().job.status, 'error');
  state.ts = state.logged = true; service.startLogin(); await service.wait(); assert.equal(service.snapshot().job.status, 'done');
}));

T('安装与登录接口受同源保护，确认值和工具名必须有效', () => fixture(async ({ service, detect }) => {
  const cfg = defaultConfig();
  const hub = createHub({ cfg, prerequisites: service, detect, configStore: { save: () => {} }, logger: () => {}, notify: () => {} });
  await new Promise(resolve => hub.ui.listen(0, '127.0.0.1', resolve)); cfg.ports.ui = hub.ui.address().port;
  const url = 'http://127.0.0.1:' + cfg.ports.ui;
  const post = (route, body, extra = {}) => fetch(url + route, { method: 'POST', headers: { 'content-type': 'application/json', ...extra }, body: JSON.stringify(body) });
  try {
    assert.equal((await post('/api/prerequisites/install', { tool: 'tailscale', confirmed: true }, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await post('/api/ts-login', {}, { 'sec-fetch-site': 'cross-site' })).status, 403);
    assert.equal((await post('/api/prerequisites/install', { tool: 'tailscale' })).status, 400);
    assert.equal((await post('/api/prerequisites/install', { tool: 'evil', confirmed: true })).status, 400);
    assert.equal((await post('/api/prerequisites/install', { tool: 'tailscale', confirmed: true })).status, 202);
    await service.wait();
    const status = await (await fetch(url + '/api/status')).json(); assert.equal(status.prerequisites.job.status, 'done');
  } finally { await hub.close(); }
}));

(async () => {
  let failed = 0;
  for (const { name, fn } of tests) { try { await fn(); console.log('✓ ' + name); } catch (e) { failed++; console.error('✗ ' + name, e); } }
  console.log(`${tests.length - failed}/${tests.length} PREREQUISITE TESTS PASSED`); process.exitCode = failed ? 1 : 0;
})();
