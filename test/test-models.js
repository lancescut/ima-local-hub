'use strict';
const assert = require('assert/strict');
const http = require('http');
const { defaultConfig, normalizeConfig } = require('../lib/config');
const { chatUrl, migrateModels, prepareModel, changeModels, viewModels, testModel } = require('../lib/models');
const { createProxy } = require('../lib/proxy-core');
const { createHub } = require('../hub');
const tests = [];
const T = (name, fn) => tests.push([name, fn]);
const listen = s => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const close = s => new Promise(r => { s.closeAllConnections(); s.close(r); });
const config = () => migrateModels(defaultConfig());
const input = { name: '办公室', model: 'same-model', publicId: 'office', url: 'https://example.invalid/v1/chat/completions', apiKey: 'upstream-test' };

T('完整 URL 保持不变；主机与 /v1 正确补全，不重复拼接', () => {
  assert.equal(chatUrl('http://192.168.1.2:8000'), 'http://192.168.1.2:8000/v1/chat/completions');
  assert.equal(chatUrl('http://192.168.1.2:8000/v1/'), 'http://192.168.1.2:8000/v1/chat/completions');
  assert.equal(chatUrl('https://host.invalid/custom/chat/completions'), 'https://host.invalid/custom/chat/completions');
  for (const url of ['file:///tmp/file', 'https://u:p@host.invalid', 'https://host.invalid/#a', 'https://host.invalid/?key=a']) assert.throws(() => chatUrl(url));
});
T('迁移保留旧后端、显式路由、入口、密钥；重启不重复创建模型', () => {
  const cfg = defaultConfig();
  cfg.backends = [{ name: 'a', type: 'openai', url: 'https://a.invalid', models: ['same'], apiKey: 'old-upstream' }, { name: 'b', type: 'openai', url: 'https://b.invalid', models: ['same'] }];
  cfg.modelRoutes = { same: 'b' }; cfg.defaultBackend = 'b';
  const before = structuredClone(cfg); migrateModels(cfg);
  assert.deepEqual(cfg.backends, before.backends); assert.deepEqual(cfg.entrances, before.entrances); assert.equal(cfg.apiKey, before.apiKey);
  assert.equal(cfg.modelServices.find(m => m.publicId === 'same').backendName, 'b');
  assert.equal(cfg.modelServices.find(m => m.backendName === 'a').publicId, 'same-2');
  const saved = JSON.stringify(cfg); assert.equal(JSON.stringify(migrateModels(normalizeConfig(JSON.parse(saved)))), saved);
});
T('同 URL 多模型、不同 URL 同名模型可保存，重复 ima ID 拒绝', () => {
  let cfg = changeModels(config(), 'save', input);
  cfg = changeModels(cfg, 'save', { ...input, url: 'https://b.invalid/v1', publicId: 'home' });
  cfg = changeModels(cfg, 'save', { ...input, model: 'other-model', publicId: 'other' });
  assert.equal(cfg.modelServices.length, 3);
  assert.throws(() => changeModels(cfg, 'save', input), /已存在/);
});
T('编辑留空保留 Key，显式清除生效；删除/停用默认模型自动选择且保留入口', () => {
  let cfg = changeModels(config(), 'save', input), id = cfg.defaultModelId;
  const key = cfg.apiKey, entrances = structuredClone(cfg.entrances);
  cfg = changeModels(cfg, 'save', { ...input, id, apiKey: '', name: '改名' });
  assert.equal(cfg.backends.find(b => b.managedModel).apiKey, 'upstream-test');
  assert.ok(!JSON.stringify(viewModels(cfg)).includes('upstream-test'));
  cfg = changeModels(cfg, 'save', { ...input, id, clearApiKey: true }); assert.equal(cfg.backends[0].apiKey, '');
  cfg = changeModels(cfg, 'save', { ...input, publicId: 'second' });
  cfg = changeModels(cfg, 'toggle', { id, enabled: false }); assert.notEqual(cfg.defaultModelId, id);
  assert.throws(() => changeModels(cfg, 'default', { id }), /启用/);
  cfg = changeModels(cfg, 'delete', { id: cfg.defaultModelId }); assert.equal(cfg.defaultModelId, '');
  assert.equal(cfg.apiKey, key); assert.deepEqual(cfg.entrances, entrances);
});
T('更换主机或端口时不沿用原上游 Key；同主机改路径可沿用', () => {
  let cfg = changeModels(config(), 'save', input); const id = cfg.defaultModelId;
  for (const url of ['https://other.invalid/v1/chat/completions', 'https://example.invalid:8443/v1/chat/completions']) {
    assert.throws(() => changeModels(cfg, 'save', { ...input, id, url, apiKey: '' }), /重新填写/);
    assert.throws(() => prepareModel(cfg, { ...input, id, url, apiKey: '' }), /重新填写/, '测试草稿同样不能带出原 Key');
  }
  const moved = changeModels(cfg, 'save', { ...input, id, url: 'https://other.invalid/v1', apiKey: 'new-upstream' });
  assert.equal(moved.backends.find(b => b.managedModel).apiKey, 'new-upstream');
  const cleared = changeModels(cfg, 'save', { ...input, id, url: 'https://other.invalid/v1', apiKey: '', clearApiKey: true });
  assert.equal(cleared.backends.find(b => b.managedModel).apiKey, '');
  cfg = changeModels(cfg, 'save', { ...input, id, url: 'https://example.invalid/custom/chat', apiKey: '' });
  assert.equal(cfg.backends.find(b => b.managedModel).apiKey, 'upstream-test');
});
T('HTTP 内网需明确确认；危险地址和非法密钥被拒绝', () => {
  assert.throws(() => prepareModel(config(), { ...input, url: 'http://192.168.1.2:8000' }), /明文/);
  assert.doesNotThrow(() => prepareModel(config(), { ...input, url: 'http://192.168.1.2:8000', allowInsecureHttp: true }));
  assert.throws(() => prepareModel(config(), { ...input, apiKey: 'bad\r\nheader' }));
});
T('编辑迁移模型保留高级参数；最后一个引用删除后清理旧凭证', () => {
  let cfg = defaultConfig();
  cfg.backends = [{ name: 'legacy', type: 'openai', url: 'https://old.invalid', models: ['one', 'two'], apiKey: 'old-private', timeoutMs: 12345 }];
  migrateModels(cfg);
  const one = cfg.modelServices.find(m => m.publicId === 'one'), two = cfg.modelServices.find(m => m.publicId === 'two');
  cfg = changeModels(cfg, 'save', { ...input, id: one.id, publicId: 'one', clearApiKey: true });
  assert.ok(cfg.backends.some(b => b.name === 'legacy')); assert.equal(cfg.backends.find(b => b.managedModel).timeoutMs, 12345);
  cfg = changeModels(cfg, 'delete', { id: two.id });
  assert.ok(!JSON.stringify(cfg).includes('old-private')); assert.equal(cfg.backends.length, 1);
});
T('真实请求按别名选择准确 URL、上游模型与 Key；未知/停用 ID 不误回探测成功', async () => {
  const seen = [];
  const upstream = http.createServer(async (req, res) => {
    let body = ''; for await (const c of req) body += c;
    seen.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { content: 'real-upstream' } }] }));
  });
  const port = await listen(upstream);
  let cfg = changeModels(config(), 'save', { ...input, url: `http://127.0.0.1:${port}/custom/chat/completions` });
  cfg = changeModels(cfg, 'save', { ...input, publicId: 'home', model: 'model-at-home', url: `http://127.0.0.1:${port}/v1` });
  const proxy = createProxy(cfg); const pp = await listen(proxy);
  const send = (model, long = true) => fetch(`http://127.0.0.1:${pp}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${cfg.apiKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ model, messages: [{ role: 'user', content: long ? 'a'.repeat(1200) : 'hi' }] }) });
  try {
    assert.equal((await send('office')).status, 200); assert.equal((await send('home')).status, 200);
    assert.deepEqual(seen.map(x => [x.path, x.body.model, x.auth]), [['/custom/chat/completions', 'same-model', 'Bearer upstream-test'], ['/v1/chat/completions', 'model-at-home', 'Bearer upstream-test']]);
    const short = await (await send('home', false)).json(); assert.equal(short.choices[0].message.content, 'real-upstream');
    assert.equal((await send('unknown', false)).status, 404);
    for (const body of ['null', '[]', 'true']) {
      const invalid = await fetch(`http://127.0.0.1:${pp}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${cfg.apiKey}`, 'content-type': 'application/json' }, body });
      assert.equal(invalid.status, 400);
    }
    cfg.modelServices[0].enabled = false; assert.equal((await send('office', false)).status, 404);
    const list = await (await fetch(`http://127.0.0.1:${pp}/v1/models`, { headers: { authorization: `Bearer ${cfg.apiKey}` } })).json();
    assert.deepEqual(list.data.map(m => m.id), ['home']);
    const real = await testModel(cfg.backends[0]); assert.equal(real.ok, true); assert.equal(seen.length, 4); assert.ok(JSON.stringify(seen[3].body).length < 600);
  } finally { await close(proxy); await close(upstream); }
});
T('测试区分鉴权/路径/无效回复/重定向/超时，不泄漏上游响应', async () => {
  let status = 401, reply = 'sensitive-upstream-message', hang = false;
  const upstream = http.createServer((req, res) => { req.resume(); if (hang) return; res.writeHead(status, { location: 'http://127.0.0.1:1' }); res.end(reply); });
  const port = await listen(upstream);
  const backend = prepareModel(config(), { ...input, url: `http://127.0.0.1:${port}/v1` }).backend;
  try {
    assert.match((await testModel(backend)).message, /鉴权/);
    status = 404; assert.match((await testModel(backend)).message, /不存在/);
    status = 302; assert.equal((await testModel(backend)).status, 302);
    status = 200; assert.equal((await testModel(backend)).ok, false);
    reply = '{}'; assert.equal((await testModel(backend)).ok, false);
    reply = 'null'; assert.equal((await testModel(backend)).ok, false);
    hang = true; assert.match((await testModel(backend, 50)).message, /超时/);
  } finally { await close(upstream); }
});
T('管理 API 即时保存且不启动隧道；保存失败不改变运行配置，同源保护覆盖模型操作', async () => {
  let fail = false, saves = 0, tunnelChanges = 0;
  const cfg = defaultConfig();
  const hub = createHub({ cfg, configStore: { save: () => { if (fail) throw new Error('disk full'); saves++; } }, logger: () => {},
    tunnels: { CloudflaredQuick: class { stop() {} }, funnelSet: () => { tunnelChanges++; } },
    prerequisites: { snapshot: () => ({}), close: async () => {} } });
  cfg.ports.ui = await listen(hub.ui);
  const post = (route, body, headers = {}) => fetch(`http://127.0.0.1:${cfg.ports.ui}/api/models/${route}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  try {
    const initial = JSON.stringify(cfg.entrances), key = cfg.apiKey;
    assert.equal((await post('save', input)).status, 200); assert.equal(saves, 1); assert.equal(tunnelChanges, 0);
    assert.equal(JSON.stringify(cfg.entrances), initial); assert.equal(cfg.apiKey, key);
    const before = JSON.stringify(cfg); fail = true;
    assert.equal((await post('save', { ...input, publicId: 'another' })).status, 500); assert.equal(JSON.stringify(cfg), before);
    for (const route of ['save', 'test', 'delete', 'default', 'toggle']) assert.equal((await post(route, {}, { origin: 'https://evil.invalid' })).status, 403);
    assert.equal((await post('test', null)).status, 400);
  } finally { await hub.close(); }
});
(async () => { let failures = 0; for (const [name, fn] of tests) { try { await fn(); console.log('✓ ' + name); } catch (e) { failures++; console.error('✗ ' + name, e); } } console.log(`${tests.length - failures}/${tests.length} MODEL TESTS PASSED`); process.exitCode = failures ? 1 : 0; })();
