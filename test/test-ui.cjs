const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');
const root = path.join(__dirname, '..');
const { defaultConfig } = require('../lib/config');
const { migrateModels, changeModels, viewModels, prepareModel } = require('../lib/models');
let state, calls, modelConfig, failInstall = false;
function reset(ready = false) {
  calls = []; failInstall = false;
  modelConfig = migrateModels(defaultConfig());
  state = { installed: false, version: '1.1.0', health: {}, alerts: [], stats: {}, verify: {}, backends: [], models: [], imaCard: { urls: [], models: ['demo-model'] },
    detect: { tailscale: { installed: ready, logged: ready }, cloudflared: { installed: ready }, ollama: { running: true, models: [{ name: 'demo-model' }] }, hardware: {} },
    prerequisites: { tools: { tailscale: { autoInstall: true, website: 'https://tailscale.com/download/windows' }, cloudflared: { autoInstall: true, website: 'https://developers.cloudflare.com/tunnel/downloads/' } }, job: null } };
}
reset();
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (!url.pathname.startsWith('/api/')) {
    const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    if (!['index.html', 'style.css', 'bootstrap.js', 'app.js', 'logo.png', 'favicon.ico'].includes(name)) { res.writeHead(404); res.end(); return; }
    res.setHeader('content-type', ({ html: 'text/html; charset=utf-8', css: 'text/css', js: 'text/javascript', png: 'image/png', ico: 'image/x-icon' })[name.split('.').pop()]);
    res.end(fs.readFileSync(path.join(root, 'public', name))); return;
  }
  let body = ''; for await (const chunk of req) body += chunk;
  const input = body ? JSON.parse(body) : {};
  if (req.method === 'POST') calls.push({ route: url.pathname, input });
  let output = state;
  if (url.pathname.startsWith('/api/models/')) {
    try {
      if (url.pathname.endsWith('/test')) { if (!input.saved) prepareModel(modelConfig, input); output = { ok: true, message: '真实对话测试成功，内网模型已返回响应', elapsedMs: 25 }; }
      else { modelConfig = changeModels(modelConfig, url.pathname.split('/').pop(), input); state.models = viewModels(modelConfig); state.imaCard.models = state.models.filter(m => m.enabled).map(m => m.publicId); output = { models: state.models }; }
    } catch (e) { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: e.message })); return; }
  } else if (url.pathname === '/api/prerequisites/install') {
    const job = state.prerequisites.job = { id: String(Date.now()), kind: 'install', tool: input.tool, active: true, status: 'downloading', progress: 50, message: '正在从官方来源下载…' };
    setTimeout(() => { job.active = false; job.status = failInstall ? 'error' : 'done'; job.message = failInstall ? '下载失败，请检查网络后重试' : '安装完成'; if (!failInstall) state.detect[input.tool].installed = true; }, 900);
    output = state.prerequisites;
  } else if (url.pathname === '/api/ts-login') {
    state.prerequisites.job = { id: String(Date.now()), kind: 'login', tool: 'tailscale', active: true, status: 'waiting_login', message: '请完成账号登录', url: 'https://login.tailscale.com/a/test-fixture' }; output = state.prerequisites;
  } else if (url.pathname === '/api/install') {
    state.installed = true; state.install = { done: true, steps: [], error: null }; output = { started: true };
  } else if (url.pathname === '/api/detect') output = state.detect;
  res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(output));
});
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ viewport: { width: 920, height: 620 } });
  const page = await context.newPage();
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  const base = 'http://127.0.0.1:' + server.address().port;
  const open = async () => { await page.goto(base); await page.locator('nav button[data-tab="settings"]').click(); await page.getByRole('button', { name: '开始配置', exact: true }).waitFor(); };
  const called = route => calls.filter(c => c.route === route);
  try {
    await open();
    
    page.once('dialog', d => d.dismiss());
    await page.getByRole('button', { name: '安装 Tailscale', exact: true }).click();
    assert.equal(calls.length, 0); console.log('PASS: cancelled confirmation causes no installation');
    page.once('dialog', d => d.accept());
    await page.getByRole('button', { name: '安装 cloudflared', exact: true }).click();
    await page.locator('#prerequisiteProgress').getByText('安装完成', { exact: false }).waitFor({ timeout: 10000 });
    assert.equal(called('/api/install').length, 0); assert.equal(state.detect.cloudflared.installed, true);
    console.log('PASS: standalone tool install updates readiness without enabling a tunnel');
    reset(); await open(); page.once('dialog', d => d.accept());
    await page.getByRole('button', { name: '开始配置', exact: true }).click();
    await page.getByRole('link', { name: '打开官方登录页面' }).waitFor({ timeout: 12000 });
    assert.equal(called('/api/prerequisites/install').length, 1); assert.equal(called('/api/ts-login').length, 1); assert.equal(called('/api/install').length, 0);
    
    state.detect.tailscale.logged = true; Object.assign(state.prerequisites.job, { active: false, status: 'done', message: '已登录', url: '' });
    await page.locator('#setupCard').waitFor({ state: 'hidden', timeout: 10000 });
    assert.equal(called('/api/install').length, 1); console.log('PASS: missing tool → confirm → install → official login → automatic configuration');
    reset(true); await open(); await page.getByRole('button', { name: '开始配置', exact: true }).click();
    await page.locator('#setupCard').waitFor({ state: 'hidden', timeout: 10000 });
    assert.equal(called('/api/prerequisites/install').length, 0); assert.equal(called('/api/ts-login').length, 0); assert.equal(called('/api/install').length, 1);
    console.log('PASS: existing tools and login proceed directly to configuration');
    reset(); failInstall = true; await open(); page.once('dialog', d => d.accept());
    await page.getByRole('button', { name: '开始配置', exact: true }).click();
    await page.locator('#prerequisiteProgress').getByText('下载失败', { exact: false }).waitFor({ timeout: 10000 });
    await page.getByRole('button', { name: '开始配置', exact: true }).waitFor();
    assert.equal(called('/api/install').length, 0); console.log('PASS: download failure offers retry and never configures');
    reset(); await open(); await page.locator('#optTs input').uncheck(); await page.locator('#optCf input').check(); await page.locator('#cfConsent').check();
    page.once('dialog', d => d.accept()); await page.getByRole('button', { name: '开始配置', exact: true }).click();
    await page.locator('#setupCard').waitFor({ state: 'hidden', timeout: 10000 });
    assert.deepEqual(called('/api/prerequisites/install').map(c => c.input.tool), ['cloudflared']); assert.equal(called('/api/ts-login').length, 0);
    assert.equal(called('/api/install')[0].input.entrances.tailscale, false); console.log('PASS: Cloudflare-only selection installs only cloudflared');
    reset(true); await open();
    await page.locator('nav button[data-tab="models"]').click();
    await page.locator('#tab-models').getByRole('button', { name: '＋ 添加模型' }).click();
    await page.locator('#rName').fill('办公室模型'); await page.locator('#rUrl').fill('http://192.168.1.50:8000/v1'); await page.locator('#rModel').fill('same-model'); await page.locator('#rPublicId').fill('office'); await page.locator('#rKey').fill('ui-test-private-key');
    await page.locator('#testModelBtn').click(); await page.locator('#rMsg').getByText('明文', { exact: false }).waitFor();
    assert.equal(modelConfig.modelServices.length, 0);
    await page.locator('#rInsecure').check(); await page.locator('#testModelBtn').click(); await page.locator('#rMsg').getByText('真实对话测试成功', { exact: false }).waitFor();
    assert.equal(modelConfig.modelServices.length, 0);
    await page.locator('#saveModelBtn').click(); await page.locator('#modelDialog').waitFor({ state: 'hidden' });
    assert.equal(called('/api/install').length, 0); assert.equal(state.models[0].publicId, 'office');
    await page.locator('[data-action="edit"]').click(); assert.equal(await page.locator('#rKey').inputValue(), '');
    await page.locator('#rName').fill('办公室主模型'); await page.locator('#saveModelBtn').click(); await page.locator('#modelDialog').waitFor({ state: 'hidden' });
    assert.equal(modelConfig.backends[0].apiKey, 'ui-test-private-key');
    await page.reload(); await page.locator('#modelSel option[value="' + state.models[0].id + '"]').waitFor({ state: 'attached' });
    assert.equal(await page.locator('#modelSel').inputValue(), state.models[0].id);
    await page.locator('#testCurrentBtn').click(); await page.locator('#overviewTest').getByText('测试成功', { exact: false }).waitFor();
    const actionRect = await page.locator('#testCurrentBtn').boundingBox(); assert.ok(actionRect.y + actionRect.height < 620);
    const shotDir = process.env.HUB_UI_SCREENSHOTS;
    if (shotDir) { fs.mkdirSync(shotDir, { recursive: true }); await page.screenshot({ path: path.join(shotDir, '1.1.0-overview.png') }); }
    state.installed = true; state.imaCard.urls = ['https://fixture.ts.net/v1/chat/completions']; state.imaCard.endpoints = [{ which: 'tailscale', url: state.imaCard.urls[0], apiKey: 'ima-fixture-key' }];
    await page.locator('nav button[data-tab="ima"]').click(); await page.locator('#vModel').getByText('office', { exact: true }).waitFor();
    assert.equal(await page.locator('#vKey').textContent(), 'ima-fixture-key');
    assert.ok(!(await page.content()).includes('ui-test-private-key'));
    console.log('PASS: independent model create/test/edit/reload, key preservation, compact overview and ima config');
    await page.locator('nav button[data-tab="models"]').click();
    if (shotDir) await page.screenshot({ path: path.join(shotDir, '1.1.0-models.png') });
    page.once('dialog', d => d.accept()); await page.locator('[data-action="toggle"]').click();
    await page.locator('.model-title').getByText('已停用', { exact: true }).waitFor();
    assert.equal(modelConfig.defaultModelId, '');
    page.once('dialog', d => d.accept()); await page.locator('[data-action="delete"]').click();
    await page.locator('#modelList').getByText('还没有模型', { exact: false }).waitFor();
    console.log('PASS: disabling/deleting a model updates the list and default');
    reset(); await page.setViewportSize({ width: 390, height: 844 }); await open();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    
    assert.deepEqual(errors, []); console.log('PASS: mobile layout and no browser script errors');
    const duplicate = await page.context().newPage();
    await duplicate.goto(base);
    await duplicate.getByRole('heading', { name: 'ImaLocalHub 已打开' }).waitFor();
    assert.equal(await duplicate.locator('#installBtn').count(), 0);
    await page.close();
    await duplicate.getByRole('button', { name: '重新打开', exact: true }).click();
    await duplicate.locator('nav button[data-tab="settings"]').click();
    await duplicate.getByRole('button', { name: '开始配置', exact: true }).waitFor();
    console.log('PASS: second window blocked; closing the first releases the UI lock');
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
})().catch(e => { console.error(e); process.exitCode = 1; server.close(); });
