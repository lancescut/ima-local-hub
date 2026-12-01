'use strict';
const assert = require('assert/strict');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const vm = require('vm');
const { execFileSync } = require('child_process');
const { createHub } = require('../hub');
const { createProxy } = require('../lib/proxy-core');
const { defaultConfig, normalizeConfig } = require('../lib/config');
const { createTunnelManager } = require('../lib/tunnels');
const { validateBackend } = require('../lib/backends');
const { isolatedEnv, assertTempPath } = require('./isolated-env');

const tests = [];
const T = (name, fn) => tests.push({ name, fn });
const listen = server => new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve(server.address().port)); });
const stop = server => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
const request = (port, { key, route = '/v1/chat/completions', body = '{}', headers = {}, method = 'POST' } = {}) => new Promise((resolve, reject) => {
  const q = http.request({ host: '127.0.0.1', port, path: route, method, agent: false, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), 'content-type': 'application/json', ...headers } }, r => {
    let text = ''; r.on('data', c => text += c); r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, text })); r.on('error', reject);
  });
  q.on('error', reject); q.end(method === 'GET' ? undefined : body);
});

async function fixture(fn) {
  const cfg = defaultConfig(), calls = [], logs = [];
  cfg.backends = [{ name: 'local', type: 'ollama', host: '127.0.0.1', port: 11434, models: ['mock'] }];
  const behavior = { failOff: false, startWait: null };
  const tunnels = {
    funnelSet: async (port, publicPort) => { calls.push(['on', port, publicPort]); return `https://fixture.ts.net:${publicPort}`; },
    funnelOff: async (...args) => { calls.push(['off', ...args]); if (behavior.failOff) throw new Error('关闭失败'); },
    funnelUrl: async () => 'https://fixture.ts.net:8443',
    funnelHealthCheck: async (url, key) => { calls.push(['health', url, key]); return { ok: true }; },
    CloudflaredQuick: class {
      constructor() { this.url = ''; this.running = false; }
      alive() { return this.running; }
      async start(port) { calls.push(['cf-start', port]); if (behavior.startWait) await behavior.startWait; this.running = true; return this.url = 'https://fixture.trycloudflare.com'; }
      async stop() { calls.push(['cf-stop']); this.running = false; this.url = ''; }
    }
  };
  const hub = createHub({ cfg, configStore: { save: () => {}, genKey: require('../lib/config').genKey }, tunnels,
    detect: { detectAll: async () => ({ tailscale: { installed: true, logged: true }, cloudflared: { installed: true }, ollama: { running: true, models: [{ name: 'mock' }] } }) }, logger: s => logs.push(s), notify: () => {} });
  const uiPort = await listen(hub.ui); cfg.ports.ui = uiPort;
  const tsPort = await listen(hub.proxyServer), cfPort = await listen(hub.cloudflareProxy);
  try { await fn({ hub, cfg, uiPort, tsPort, cfPort, calls, logs, behavior }); } finally { await hub.close(); }
}
async function install(hub, input) { await hub.runInstall({ backends: hub.cfg.backends, ...input }); }

T('轮换立即撤销旧 Key，独立入口密钥互不通用', () => fixture(async ({ cfg, uiPort, tsPort, cfPort }) => {
  cfg.entrances.tailscale.enabled = cfg.entrances.cloudflared.enabled = true;
  const old = cfg.apiKey, cfKey = cfg.entrances.cloudflared.apiKey;
  assert.equal((await request(tsPort, { key: old })).status, 200);
  const rotation = await request(uiPort, { route: '/api/key/rotate' });
  assert.equal(rotation.status, 200);
  assert.equal((await request(tsPort, { key: old })).status, 401);
  assert.equal((await request(tsPort, { key: cfg.apiKey })).status, 200);
  assert.equal((await request(cfPort, { key: cfg.apiKey })).status, 401);
  assert.equal((await request(tsPort, { key: cfKey })).status, 401);
  assert.equal((await request(cfPort, { key: cfKey })).status, 200);
  await request(uiPort, { route: '/api/key/rotate', body: JSON.stringify({ which: 'cloudflared' }) });
  assert.equal((await request(cfPort, { key: cfKey })).status, 401);
  assert.equal((await request(cfPort, { key: cfg.entrances.cloudflared.apiKey })).status, 200);
  assert.equal((await request(tsPort, { key: cfg.apiKey })).status, 200);
}));

T('管理接口拦截恶意 Host、Origin、跨站请求和伪 JSON 类型', () => fixture(async ({ uiPort, cfg, hub }) => {
  const original = cfg.apiKey;
  for (const headers of [ { host: 'evil.example' }, { origin: 'https://evil.example' }, { origin: `http://localhost:${uiPort}.evil.example` }, { 'sec-fetch-site': 'cross-site' } ]) {
    assert.equal((await request(uiPort, { route: '/api/key/rotate', headers })).status, 403);
  }
  for (const type of ['text/plain', 'application/jsonp', 'text/plain; fake=application/json']) assert.equal((await request(uiPort, { route: '/api/key/rotate', headers: { 'content-type': type } })).status, 415);
  assert.equal(cfg.apiKey, original); assert.equal(hub.state.install, null);
  assert.equal((await request(uiPort, { route: '/api/status', method: 'GET', headers: { origin: `http://127.0.0.1:${uiPort}` } })).status, 200);
  assert.equal((await request(uiPort, { route: '/api/verify/arm' })).status, 200);
}));

T('非法 JSON 请求体统一返回 400 且不改配置', () => fixture(async ({ uiPort, cfg }) => {
  const before = JSON.stringify(cfg);
  for (const route of ['/api/install', '/api/key/rotate', '/api/entrance/restart', '/api/prerequisites/install']) {
    assert.equal((await request(uiPort, { route, body: '{bad json' })).status, 400, route);
  }
  assert.equal(JSON.stringify(cfg), before);
}));

T('安装参数错误在修改配置前拒绝，远程 HTTP 要求风险确认', () => fixture(async ({ uiPort, cfg }) => {
  const previous = JSON.stringify(cfg);
  const invalid = [null, [], { backends: [{ name: 'bad', type: 'ftp' }] }, { backends: [{ name: 'bad', type: 'openai', url: 'https://' }] }, { backends: [{ name: 'bad', type: 'openai', url: 'http://192.0.2.1' }] }, { publicPort: 8888 }, { entrances: { tailscale: 'yes' } }, { entrances: { cloudflared: true } }];
  for (const input of invalid) assert.equal((await request(uiPort, { route: '/api/install', body: JSON.stringify(input) })).status, 400);
  assert.equal(JSON.stringify(cfg), previous);
  assert.doesNotThrow(() => validateBackend({ name: 'lan', type: 'openai', url: 'http://192.0.2.1', allowInsecureHttp: true }));
  assert.doesNotThrow(() => validateBackend({ name: 'local', type: 'openai', url: 'http://[::1]:1234' }));
  assert.throws(() => validateBackend({ name: 'bad', type: 'openai', url: 'https://user:password@example.com' }));
}));

T('Tailscale 启用、撤销、重新启用；停用入口不能被重启按钮打开', () => fixture(async ({ hub, cfg, uiPort, tsPort, calls }) => {
  await install(hub, { entrances: { tailscale: true, cloudflared: false } });
  assert.equal(hub.state.install.error, null);
  assert.equal(cfg.entrances.tailscale.enabled, true);
  assert.equal((await request(tsPort, { key: cfg.apiKey })).status, 200);
  await install(hub, { entrances: { tailscale: false, cloudflared: false } });
  assert.ok(calls.some(c => c[0] === 'off' && c[1] === cfg.ports.proxy && c[2] === 8443));
  assert.equal(cfg.entrances.tailscale.enabled, false); assert.equal(cfg.entrances.tailscale.url, '');
  assert.equal((await request(tsPort, { key: cfg.apiKey })).status, 503);
  assert.equal((await request(uiPort, { route: '/api/entrance/restart', body: '{"which":"tailscale"}' })).status, 409);
  await install(hub, { entrances: { tailscale: true } });
  assert.equal((await request(tsPort, { key: cfg.apiKey })).status, 200);
}));

T('关闭命令失败时保留启用状态并报告失败', () => fixture(async ({ hub, cfg, behavior }) => {
  cfg.entrances.tailscale = { enabled: true, url: 'https://fixture.ts.net:8443', publicPort: 8443 };
  behavior.failOff = true;
  await install(hub, { entrances: { tailscale: false } });
  assert.equal(cfg.entrances.tailscale.enabled, true);
  assert.match(hub.state.install.error, /关闭失败/);
}));

T('安装替换 Key 无需重启，Cloudflare 使用独立端口且拒绝 SSE 假探测', () => fixture(async ({ hub, cfg, tsPort, cfPort, calls }) => {
  const old = cfg.apiKey;
  await install(hub, { entrances: { tailscale: true, cloudflared: true }, cloudflareConsent: true, apiKey: 'sk-review-replacement-key' });
  assert.equal(hub.state.install.error, null);
  assert.ok(calls.some(c => c[0] === 'cf-start' && c[1] === cfg.ports.cloudflareProxy));
  assert.equal((await request(tsPort, { key: old })).status, 401);
  assert.equal((await request(tsPort, { key: cfg.apiKey })).status, 200);
  assert.equal((await request(cfPort, { key: cfg.entrances.cloudflared.apiKey, body: '{"stream":true}' })).status, 422);
}));

T('关闭操作等待巡检完成，巡检不会重新打开已关闭入口', () => fixture(async ({ hub, cfg, behavior, calls }) => {
  cfg.installedAt = 1; cfg.entrances.cloudflared.enabled = true; cfg.entrances.cloudflared.privacyAccepted = true;
  let release; behavior.startWait = new Promise(r => release = r);
  const health = hub.healthLoop();
  const changing = install(hub, { entrances: { tailscale: false, cloudflared: false } });
  release(); await health; await changing; await hub.healthLoop();
  assert.equal(cfg.entrances.cloudflared.enabled, false);
  assert.equal(hub.state.cf.alive(), false);
  assert.equal(calls.filter(c => c[0] === 'cf-start').length, 1);
}));

T('失败请求在正文完成前拒绝，滑动窗口有界、日志合并、到期恢复', async () => {
  let at = 0; const logs = [], alerts = [];
  const p = createProxy({ apiKey: 'review-good', backends: [] }, { now: () => at, logger: s => logs.push(s), onAuthFailure: info => alerts.push(info) });
  const port = await listen(p);
  try {
    for (let i = 0; i < 30; i++) assert.equal((await request(port)).status, 401);
    for (let i = 0; i < 10; i++) assert.equal((await request(port)).status, 429);
    assert.equal(logs.length, 2); assert.equal(alerts.length, 1);
    await new Promise((resolve, reject) => {
      const q = http.request({ host: '127.0.0.1', port, method: 'POST', headers: { 'content-length': 100000 } }, r => { assert.equal(r.statusCode, 429); r.resume(); r.on('end', () => { q.destroy(); resolve(); }); });
      q.on('error', reject); q.setTimeout(1000, () => { q.destroy(); reject(new Error('未提前拒绝正文')); }); q.write('x');
    });
    assert.equal((await request(port, { key: 'review-good' })).status, 200);
    at = 60000;
    assert.equal((await request(port)).status, 401);
  } finally { await stop(p); }
});

T('超大正文和慢正文提前拒绝；并发上限释放后恢复', async () => {
  const p = createProxy({ apiKey: 'review-good', backends: [] }, { bodyTimeoutMs: 60, maxInflight: 1 }); const port = await listen(p);
  try {
    assert.equal((await request(port, { key: 'review-good', headers: { 'content-length': 5000000 } })).status, 413);
    let held;
    const timeout = new Promise((resolve, reject) => {
      held = http.request({ host: '127.0.0.1', port, method: 'POST', headers: { authorization: 'Bearer review-good', 'content-length': 1000 } }, r => { r.resume(); r.on('end', () => resolve(r.statusCode)); });
      held.on('error', reject); held.write('x');
    });
    await new Promise(r => setTimeout(r, 15));
    assert.equal((await request(port, { key: 'review-good' })).status, 503);
    assert.equal(await timeout, 408); held.destroy();
    assert.equal((await request(port, { key: 'review-good' })).status, 200);
  } finally { await stop(p); }
});

T('旧配置中的远程 HTTP 在运行时也被阻止，OpenAI 列表携带后端凭证', async () => {
  let auth;
  const upstream = http.createServer((req, res) => { auth = req.headers.authorization; res.end('{"data":[]}'); });
  const upPort = await listen(upstream);
  const cfg = { apiKey: 'review-good', backends: [{ name: 'remote', type: 'openai', url: 'http://192.0.2.1' }] };
  const p = createProxy(cfg), port = await listen(p);
  try {
    const blocked = await request(port, { key: cfg.apiKey, body: JSON.stringify({ messages: [{ role: 'user', content: 'x'.repeat(700) }] }) });
    assert.equal(blocked.status, 502); assert.match(blocked.text, /HTTPS/);
    cfg.backends = [{ name: 'remote', type: 'openai', url: `http://127.0.0.1:${upPort}`, apiKey: 'review-upstream-key' }];
    assert.equal((await request(port, { key: cfg.apiKey, method: 'GET', route: '/v1/models' })).status, 200);
    assert.equal(auth, 'Bearer review-upstream-key');
  } finally { await stop(p); await stop(upstream); }
});

T('OpenAI 响应中断和空闲超时会关闭下游连接', async () => {
  const upstream = http.createServer((req, res) => { req.resume(); res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"partial":'); });
  const upPort = await listen(upstream);
  const cfg = { apiKey: 'review-good', backends: [{ name: 'remote', type: 'openai', url: `http://127.0.0.1:${upPort}`, timeoutMs: 30 }] };
  const p = createProxy(cfg), port = await listen(p);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', headers: { authorization: 'Bearer review-good' }, body: JSON.stringify({ messages: [{ content: 'x'.repeat(700) }] }), signal: AbortSignal.timeout(2000) });
    await assert.rejects(res.text());
  } finally { await stop(p); await stop(upstream); }
});

T('Funnel 仅关闭指定端口并检查结果，拒绝关闭其他服务', async () => {
  const calls = [];
  let otherService = false, remains = false;
  const manager = createTunnelManager({ findTailscale: async () => 'fake-tailscale', run: async (_exe, args) => {
    calls.push(args);
    if (args[0] === 'status') return { ok: true, out: JSON.stringify({ Self: { DNSName: 'fixture.ts.net.' } }) };
    if (args[1] === 'status') return { ok: true, out: JSON.stringify({ Web: { 'fixture.ts.net:8443': { Handlers: { '/': { Proxy: `http://127.0.0.1:${otherService ? 9999 : 18081}` } } } }, AllowFunnel: { 'fixture.ts.net:8443': remains } }) };
    return { ok: true, out: '' };
  } });
  await manager.funnelOff(18081, 8443);
  assert.ok(calls.some(args => JSON.stringify(args) === JSON.stringify(['funnel', '--https=8443', '18081', 'off'])));
  assert.equal(await manager.funnelSet(18081, 443), 'https://fixture.ts.net');
  otherService = true; await assert.rejects(manager.funnelOff(18081, 8443), /其他服务/);
  otherService = false; remains = true; await assert.rejects(manager.funnelOff(18081, 8443), /仍存在/);
});

T('Funnel 映射已不存在时视为已关闭；JSON 只从 stdout 解析', async () => {
  const calls = [];
  let funnelStatus = {};
  const warning = 'Warning: client version "1.104.5" != tailscaled server version "1.104.4"\n';
  const manager = createTunnelManager({ findTailscale: async () => 'fake-tailscale', run: async (_exe, args) => {
    calls.push(args);
    const json = args[0] === 'status' ? JSON.stringify({ Self: { DNSName: 'fixture.ts.net.' } }) : args[1] === 'status' ? JSON.stringify(funnelStatus) : '';
    return { ok: true, out: json + warning, stdout: json, stderr: warning };
  } });
  await manager.funnelOff(18081, 8443);
  assert.ok(!calls.some(args => args.includes('off')), '映射不存在时不应调用 off');
  assert.equal(await manager.funnelUrl(8443), 'https://fixture.ts.net:8443');
  funnelStatus = { Web: { 'fixture.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:18081' } } } }, AllowFunnel: { 'fixture.ts.net:8443': true } };
  let removed = false;
  const real = createTunnelManager({ findTailscale: async () => 'fake-tailscale', run: async (_exe, args) => {
    if (args.includes('off')) { removed = true; return { ok: true, out: '', stdout: '', stderr: '' }; }
    const json = args[1] === 'status' ? JSON.stringify(removed ? {} : funnelStatus) : '';
    return { ok: true, out: json + warning, stdout: json, stderr: warning };
  } });
  await real.funnelOff(18081, 8443);
  assert.ok(removed, 'stderr 警告不应妨碍撤销映射');
});

const freePort = () => new Promise((resolve, reject) => { const s = require('net').createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
async function startupHub(tunnels, entrance) {
  const cfg = defaultConfig();
  cfg.installedAt = Date.now();
  cfg.backends = [{ name: 'local', type: 'ollama', host: '127.0.0.1', port: 11434, models: ['mock'] }];
  cfg.entrances.tailscale = entrance;
  cfg.ports = { ui: await freePort(), proxy: await freePort(), cloudflareProxy: await freePort() };
  const hub = createHub({ cfg, configStore: { save: () => {} }, tunnels, logger: () => {}, notify: () => {},
    detect: { detectAll: async () => ({ tailscale: { installed: true, logged: true }, cloudflared: { installed: false }, ollama: { running: false, models: [] } }) } });
  return hub;
}
const idleCf = class { constructor() { this.url = ''; } alive() { return false; } async start() { return ''; } async stop() {} };

T('启动时 Tailscale 未就绪不会拖垮服务，巡检时自动恢复入口', async () => {
  let ready = false, sets = 0;
  const hub = await startupHub({
    funnelSet: async () => { sets++; if (!ready) throw new Error('tailscaled 未就绪'); return 'https://fixture.ts.net:8443'; },
    funnelOff: async () => {}, funnelUrl: async () => 'https://fixture.ts.net:8443',
    funnelHealthCheck: async () => ({ ok: ready, reason: ready ? 'http-200' : 'timeout' }), CloudflaredQuick: idleCf
  }, { enabled: true, url: 'https://fixture.ts.net:8443', publicPort: 8443 });
  try {
    await hub.start();
    assert.ok(hub.state.alerts.some(a => a.type === 'funnel-restore'));
    assert.equal(hub.state.tailscaleRestorePending, true);
    assert.ok(hub.ui.listening && hub.proxyServer.listening, '管理页和代理应已启动');
    await new Promise(r => setTimeout(r, 50)); // 等待 start() 触发的首次巡检结束
    ready = true;
    await hub.healthLoop();
    assert.equal(hub.state.tailscaleRestorePending, false);
    assert.equal(hub.state.health.tailscale.ok, true);
    assert.ok(sets >= 2);
  } finally { await hub.close(); }
});

T('启动时撤销已停用入口失败：服务照常启动并保留地址以便重试', async () => {
  const hub = await startupHub({
    funnelSet: async () => { throw new Error('不应启用'); },
    funnelOff: async () => { throw new Error('tailscaled 未就绪'); }, funnelUrl: async () => '',
    funnelHealthCheck: async () => ({ ok: false, reason: 'no-url' }), CloudflaredQuick: idleCf
  }, { enabled: false, url: 'https://fixture.ts.net:8443', publicPort: 8443 });
  try {
    await hub.start();
    assert.ok(hub.state.alerts.some(a => a.type === 'funnel-off-failed'));
    assert.equal(hub.cfg.entrances.tailscale.url, 'https://fixture.ts.net:8443');
    assert.equal(hub.cfg.entrances.tailscale.enabled, false);
  } finally { await hub.close(); }
});

function installHub(overrides = {}, setup = () => {}) {
  const cfg = defaultConfig(), calls = [], notes = [];
  cfg.backends = [{ name: 'local', type: 'ollama', host: '127.0.0.1', port: 11434, models: ['mock'] }];
  setup(cfg);
  const tunnels = {
    funnelSet: async (port, publicPort) => { calls.push(['on', publicPort]); return `https://fixture.ts.net:${publicPort}`; },
    funnelOff: async (port, publicPort) => { calls.push(['off', publicPort]); },
    funnelUrl: async () => 'https://fixture.ts.net:8443',
    funnelHealthCheck: async () => ({ ok: true }),
    CloudflaredQuick: class { constructor() { this.url = ''; this.running = false; } alive() { return this.running; }
      async start() { calls.push(['cf-start']); this.running = true; return this.url = 'https://fixture.trycloudflare.com'; }
      async stop() { calls.push(['cf-stop']); this.running = false; this.url = ''; } },
    ...overrides
  };
  const hub = createHub({ cfg, configStore: { save: () => {} }, tunnels, logger: () => {}, notify: (_t, m) => notes.push(m),
    detect: { detectAll: async () => ({ tailscale: { installed: true, logged: true }, cloudflared: { installed: true }, ollama: { running: true, models: [{ name: 'mock' }] } }) } });
  return { hub, cfg, calls, notes };
}

T('配置失败时撤销本次新建的 Funnel 映射，并恢复 Key 与后端', async () => {
  for (const override of [{ funnelSet: async () => '' }, { funnelHealthCheck: async () => ({ ok: false, reason: 'timeout' }) }]) {
    const { hub, cfg, calls } = installHub(override);
    const key = cfg.apiKey, backends = JSON.stringify(cfg.backends);
    try {
      await hub.runInstall({ backends: [{ name: 'other', type: 'ollama', host: '127.0.0.1', port: 11434, models: ['x'] }], apiKey: 'sk-new-install-key', entrances: { tailscale: true } });
      assert.ok(hub.state.install.error);
      assert.equal(cfg.entrances.tailscale.enabled, false, '失败后不能保持启用');
      assert.ok(calls.some(c => c[0] === 'off' && c[1] === 8443), '应撤销本次创建的映射');
      assert.equal(cfg.apiKey, key); assert.equal(JSON.stringify(cfg.backends), backends);
    } finally { await hub.close(); }
  }
});

T('原已启用的入口在同端口重配失败时保持原样', async () => {
  const { hub, cfg, calls } = installHub({ funnelHealthCheck: async () => ({ ok: false, reason: 'timeout' }) },
    c => { c.entrances.tailscale = { enabled: true, url: 'https://fixture.ts.net:8443', publicPort: 8443 }; });
  try {
    await hub.runInstall({ backends: cfg.backends, entrances: { tailscale: true } });
    assert.ok(hub.state.install.error);
    assert.equal(cfg.entrances.tailscale.enabled, true);
    assert.ok(!calls.some(c => c[0] === 'off'));
  } finally { await hub.close(); }
});

T('新启用的 Cloudflare 隧道自检失败时停止并标为关闭', async () => {
  const { hub, cfg, calls } = installHub({ funnelHealthCheck: async url => ({ ok: !url.includes('trycloudflare'), reason: 'http-502' }) });
  try {
    await hub.runInstall({ backends: cfg.backends, entrances: { tailscale: true, cloudflared: true }, cloudflareConsent: true });
    assert.match(hub.state.install.error, /Cloudflare/);
    assert.equal(cfg.entrances.cloudflared.enabled, false); assert.equal(cfg.entrances.cloudflared.url, '');
    assert.ok(calls.some(c => c[0] === 'cf-stop'));
    assert.equal(cfg.entrances.tailscale.enabled, true, '已成功的 Tailscale 入口保持真实状态');
  } finally { await hub.close(); }
});

T('入口持续不可达只告警一次，恢复时提示，冷却期内不重复弹通知', async () => {
  let ok = false;
  const { hub, notes } = installHub({ funnelHealthCheck: async () => ({ ok, reason: ok ? 'http-200' : 'timeout' }) },
    c => { c.installedAt = Date.now(); c.entrances.tailscale = { enabled: true, url: 'https://fixture.ts.net:8443', publicPort: 8443 }; });
  try {
    for (let i = 0; i < 4; i++) await hub.healthLoop();
    assert.equal(notes.filter(m => m.includes('自检失败')).length, 1);
    ok = true; await hub.healthLoop();
    assert.equal(notes.filter(m => m.includes('已恢复')).length, 1);
    ok = false; await hub.healthLoop();
    assert.equal(notes.filter(m => m.includes('自检失败')).length, 1, '冷却期内再次中断不重复弹通知');
  } finally { await hub.close(); }
});

T('数据目录被其他账户抢先创建时拒绝写入密钥', () => {
  const { ownerAllowed, assertDataDirOwner } = require('../lib/config');
  const me = 'S-1-5-21-1-2-3-1001';
  assert.ok(ownerAllowed(me, me)); assert.ok(ownerAllowed('S-1-5-32-544', me)); assert.ok(ownerAllowed('S-1-5-18', me));
  assert.ok(!ownerAllowed('S-1-5-21-1-2-3-1002', me)); assert.ok(!ownerAllowed('', me));
  if (process.platform !== 'win32') return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ima-owner-test-'));
  try {
    assert.throws(() => assertDataDirOwner(dir, () => ({ owner: 'S-1-5-21-1-2-3-1002', current: me })), /所有者/);
    fs.mkdirSync(dir + '-x');
    assert.throws(() => assertDataDirOwner(dir + '-x', () => { throw new Error('boom'); }), /无法确认/);
    assertDataDirOwner(dir); // 本测试自己创建的目录：真实查询应通过
  } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(dir + '-x', { recursive: true, force: true }); }
});

T('管理页禁止被嵌入、版本号由 package.json 注入；超限请求收到 413 而不是连接重置', () => fixture(async ({ uiPort }) => {
  const page = await request(uiPort, { route: '/', method: 'GET' });
  assert.equal(page.status, 200);
  assert.equal(page.headers['x-frame-options'], 'DENY');
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.ok(!page.text.includes('__VERSION__')); assert.ok(page.text.includes(`?v=${require('../package.json').version}`));
  const big = await request(uiPort, { route: '/api/key/rotate', body: JSON.stringify({ pad: 'x'.repeat(70 * 1024) }) });
  assert.equal(big.status, 413);
}));

T('配置文件被短暂占用时重试替换，其他错误立即报告', () => {
  const { renameWithRetry } = require('../lib/config');
  let calls = 0;
  renameWithRetry('a', 'b', () => { if (++calls < 3) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); });
  assert.equal(calls, 3);
  calls = 0;
  assert.throws(() => renameWithRetry('a', 'b', () => { calls++; throw Object.assign(new Error('nope'), { code: 'ENOENT' }); }), /nope/);
  assert.equal(calls, 1);
  assert.throws(() => renameWithRetry('a', 'b', () => { throw Object.assign(new Error('locked'), { code: 'EPERM' }); }, 2), /locked/);
});

T('旧 CF 共享 Key 被撤销；仅 TS 的旧配置保留 Key；损坏配置停止启动', () => {
  const legacy = { apiKey: 'sk-review-existing-key', backends: [], ports: { ui: 18080, proxy: 18081 }, entrances: { cloudflared: { enabled: true } } };
  const cfg = normalizeConfig(legacy);
  assert.notEqual(cfg.apiKey, legacy.apiKey); assert.notEqual(cfg.apiKey, cfg.entrances.cloudflared.apiKey); assert.equal(cfg.ports.cloudflareProxy, 18082); assert.equal(cfg.entrances.cloudflared.privacyAccepted, false);
  const tsOnly = normalizeConfig({ ...legacy, entrances: {} }); assert.equal(tsOnly.apiKey, legacy.apiKey);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ima-config-test-'));
  try {
    const dir = assertTempPath(path.join(temp, 'ImaLocalHub'));
    fs.mkdirSync(dir, { recursive: true }); const file = path.join(dir, 'config.json');
    const env = isolatedEnv({ HUB_ENV: 'security-test', IMA_HUB_DATA_DIR: dir });
    // 子进程在写入前再次确认数据目录就是本测试的临时目录，否则不读写任何配置。
    const guard = "const c=require('./lib/config');if(c.dataDir()!==process.env.IMA_HUB_DATA_DIR){console.error('data dir not isolated: '+c.dataDir());process.exit(3);}";
    execFileSync(process.execPath, ['-e', guard + "const cfg=c.defaultConfig();c.save(cfg);if(c.load().apiKey!==cfg.apiKey)process.exitCode=1;"], { cwd: path.join(__dirname, '..'), env, windowsHide: true });
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    fs.writeFileSync(file, '{broken');
    const result = execFileSync(process.execPath, ['-e', guard + "try { c.load(); process.exitCode=1; } catch(e) { console.log(e.message); }"], { cwd: path.join(__dirname, '..'), env, encoding: 'utf8', windowsHide: true });
    assert.match(result, /配置损坏/); assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
  } finally { assert.ok(path.resolve(temp).startsWith(path.resolve(os.tmpdir()) + path.sep)); fs.rmSync(temp, { recursive: true }); }
});

T('界面默认关闭 CF、按入口匹配密钥；未确认 HTTP 风险前不发送凭证', async () => {
  const elements = new Map(); let outbound = 0;
  const element = id => {
    if (!elements.has(id)) elements.set(id, { dataset: {}, value: '', checked: false, textContent: '', innerHTML: '', classList: { toggle() {}, remove() {}, add() {} }, querySelector: () => ({ disabled: false }), addEventListener() {} });
    return elements.get(id);
  };
  const context = vm.createContext({ document: { getElementById: element, querySelector: () => element('details') }, window: { addEventListener() {} }, fetch: () => { outbound++; return new Promise(() => {}); }, setInterval() {}, URL, AbortSignal });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8'), context);
  vm.runInContext("ST={installed:false,detect:{tailscale:{installed:true},cloudflared:{installed:true}}}; renderEntrances();", context);
  const cfInput = element('entranceOpts').innerHTML.match(/id="optCf">\s*<input[^>]+>/)[0];
  assert.ok(!/\schecked(?:\s|=|>)/.test(cfInput)); assert.match(element('entranceOpts').innerHTML, /Cloudflare 可见/);
  vm.runInContext("ST={installed:true,imaCard:{urls:['https://a','https://b'],endpoints:[{which:'tailscale',url:'https://a',apiKey:'ts-test'},{which:'cloudflared',url:'https://b',apiKey:'cf-test'}],models:['demo']}};chosenEntrance='cloudflared';renderImaCard();", context);
  assert.equal(element('vUrl').textContent, 'https://b'); assert.equal(element('vKey').textContent, 'cf-test');
  const { prepareModel } = require('../lib/models');
  assert.throws(() => prepareModel({ modelServices: [], backends: [] }, { url: 'http://192.0.2.1', model: 'test:model', apiKey: 'review-sensitive' }), /明文/);
});

T('运行时基线拒绝旧补丁，接受已修复分支', () => {
  const { isSupportedRuntime } = require('../lib/runtime');
  for (const version of ['18.20.0', '22.14.0', '22.23.3', '24.18.0', '24.22.0', '26.12.0']) assert.equal(isSupportedRuntime(version), false);
  for (const version of ['22.23.4', '22.24.0', '24.22.1', '26.12.1']) assert.equal(isSupportedRuntime(version), true);
});

(async () => {
  let failed = 0;
  for (const t of tests) { try { await t.fn(); console.log(`✓ ${t.name}`); } catch (e) { failed++; console.error(`✗ ${t.name}: ${e.stack}`); } }
  console.log(`${tests.length - failed}/${tests.length} SECURITY TESTS PASSED`);
  process.exitCode = failed ? 1 : 0;
})();
