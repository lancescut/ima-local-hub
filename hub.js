// ImaLocalHub 守护进程：UI(18080) + 代理(18081) + 健康巡检 + 变更检测 + 验证闭环
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const defaultConfigStore = require('./lib/config');
const { createProxy } = require('./lib/proxy-core');
const defaultDetect = require('./lib/detect');
const defaultTunnels = require('./lib/tunnels');
const { validateBackends } = require('./lib/backends');
const { migrateModels, viewModels, prepareModel, changeModels, testModel } = require('./lib/models');
const { createPrerequisites } = require('./lib/prerequisites');
const { execFile } = require('child_process');
const VERSION = require('./package.json').version;

function createHub(options = {}) {
  const config = options.configStore || defaultConfigStore;
  const detect = options.detect || defaultDetect;
  const tunnels = options.tunnels || defaultTunnels;
  const cfg = options.cfg || config.load();
  migrateModels(cfg);
  const ALERT_COOLDOWN_MS = options.alertCooldownMs ?? 30 * 60 * 1000;
  let testingModel = false;
  const LOG_LINES = [];
  const log = (m) => { const l = `[${new Date().toISOString()}] ${m}`; LOG_LINES.push(l); if (LOG_LINES.length > 500) LOG_LINES.shift(); (options.logger || console.log)(l); };
  let healthJob = null, changingEntrances = false, healthTimer = null;

  // ---------- 状态 ----------
  const S = {
    detectCache: null,            // 环境检测缓存
    cf: new tunnels.CloudflaredQuick(),
    health: { tailscale: null, cloudflared: null, at: 0 },
    alerts: [],                   // {at, type, msg}
    install: null,                // 安装作业 {steps, done, error, startedAt}
    stats: { proxyRequests: 0, lastRealAt: 0 },
    tailscaleRestorePending: false // 启动时恢复 Funnel 失败（如 tailscaled 尚未就绪），由巡检重试
  };
  const prerequisites = options.prerequisites || createPrerequisites({ detect,
    onRefresh: async () => { S.detectCache = await detect.detectAll(); }
  });
  // 同类持续性告警（入口不可达、鉴权失败）在冷却期内只记日志，不重复弹系统通知。
  const lastAlertAt = new Map();
  function alert(type, msg, { cooldownMs = 0 } = {}) {
    const now = Date.now();
    if (cooldownMs && now - (lastAlertAt.get(type) ?? -Infinity) < cooldownMs) { log(`[ALERT:${type}]（冷却期内已合并）${msg}`); return; }
    lastAlertAt.set(type, now);
    S.alerts.unshift({ at: now, type, msg });
    if (S.alerts.length > 20) S.alerts.pop();
    log(`[ALERT:${type}] ${msg}`);
    notify('ImaLocalHub', msg);
  }

  // ---------- 通知（尽力而为） ----------
  function notify(title, msg) {
    if (options.notify) return options.notify(title, msg);
    if (process.platform !== 'win32') return;
    const clean = s => String(s).replace(/[^a-zA-Z0-9 .,:;()\-_/\\\u4e00-\u9fff]/g, '').slice(0, 180); // 白名单字符，防注入
    const ps = `Add-Type -AssemblyName System.Windows.Forms; $n=New-Object System.Windows.Forms.NotifyIcon; $n.Icon=[System.Drawing.SystemIcons]::Information; $n.Visible=$true; $n.ShowBalloonTip(8000,'${clean(title)}','${clean(msg)}', 'Info'); Start-Sleep 6; $n.Dispose()`;
    try { execFile('powershell', ['-NoProfile', '-Command', ps], { timeout: 15000, windowsHide: true }, () => {}); } catch {}
  }

  // ---------- 代理 ----------
  const proxyHooks = which => ({
    getApiKey: () => which === 'tailscale' ? cfg.apiKey : cfg.entrances.cloudflared.apiKey,
    isEnabled: () => cfg.entrances[which].enabled === true,
    ...(which === 'cloudflared' ? { allowStreaming: false } : {}),
    logger: m => log(`[proxy] ${m}`),
    onAuthFailure: () => alert(`auth-failures-${which}`, `${which === 'tailscale' ? 'Tailscale' : 'Cloudflare'} 入口出现密集鉴权失败，已提前拒绝并合并日志，请检查密钥使用情况`, { cooldownMs: ALERT_COOLDOWN_MS }),
    onRequest: (info) => {
      S.stats.proxyRequests++;
      if (info.authOk && info.size >= 1000) S.stats.lastRealAt = Date.now();
      if (cfg.verify.armed && info.authOk && info.url.includes('/chat/completions') && info.size >= 1000) {
        cfg.verify.armed = false; cfg.verify.verifiedAt = Date.now();
        config.save(cfg);
        // 只代表请求已到达本机，后端是否成功回复须在 ima 中确认。
        alert('verify-ok', 'ima 的对话请求已到达本机，请在 ima 中确认模型实际回复');
      }
    }
  });
  const proxyServer = createProxy(cfg, proxyHooks('tailscale'));
  const cloudflareProxy = createProxy(cfg, proxyHooks('cloudflared'));

  // ---------- 验证闭环 ----------
  function armVerify() { cfg.verify.armed = true; cfg.verify.armedAt = Date.now(); cfg.verify.verifiedAt = null; config.save(cfg); }

  // ---------- ima 配置卡 ----------
  function imaCard() {
    const endpoints = [];
    if (cfg.entrances.tailscale.enabled && cfg.entrances.tailscale.url) endpoints.push({ which: 'tailscale', url: cfg.entrances.tailscale.url + '/v1/chat/completions', apiKey: cfg.apiKey });
    if (cfg.entrances.cloudflared.enabled && cfg.entrances.cloudflared.url) endpoints.push({ which: 'cloudflared', url: cfg.entrances.cloudflared.url + '/v1/chat/completions', apiKey: cfg.entrances.cloudflared.apiKey });
    const models = cfg.modelServices.filter(m => m.enabled).map(m => m.publicId);
    return { urls: endpoints.map(e => e.url), apiKey: endpoints[0]?.apiKey || cfg.apiKey, endpoints, models, verifiedAt: cfg.verify.verifiedAt };
  }

  // ---------- 健康巡检 ----------
  async function checkHealth() {
    try {
      if (cfg.entrances.tailscale.enabled) {
        if (S.tailscaleRestorePending) {
          try { await tunnels.funnelSet(cfg.ports.proxy, cfg.entrances.tailscale.publicPort || 8443); S.tailscaleRestorePending = false; log('[health] Tailscale 入口已恢复'); }
          catch (e) { log(`[health] Tailscale 入口恢复失败，稍后重试: ${e.message}`); }
        }
        const url = await tunnels.funnelUrl(cfg.entrances.tailscale.publicPort || 8443);
        const h = await tunnels.funnelHealthCheck(url, cfg.apiKey);
        const wasOk = S.health.tailscale ? S.health.tailscale.ok : true;
        S.health.tailscale = { ...h, url, at: Date.now() };
        // 只在状态变化时告警：持续不可达不再每 30 秒弹一次通知。
        if (!h.ok && wasOk && cfg.installedAt) alert('funnel-down', `Tailscale 入口本机自检失败（${h.reason}），请检查入口或手动重启`, { cooldownMs: ALERT_COOLDOWN_MS });
        else if (h.ok && !wasOk) alert('funnel-up', 'Tailscale 入口本机自检已恢复');
      }
      if (cfg.entrances.cloudflared.enabled) {
        if (!S.cf.alive() && cfg.installedAt) {
          log('[cloudflared] 进程已退出，自动重启');
          const url = await S.cf.start(cfg.ports.cloudflareProxy);
          if (url && url !== cfg.entrances.cloudflared.url) {
            const old = cfg.entrances.cloudflared.url;
            cfg.entrances.cloudflared.url = url; config.save(cfg);
            alert('url-changed', `Cloudflare 入口地址已变更（${old} → ${url}），请在 ima 中更新接口地址`);
          }
        }
        const h = S.cf.url ? await tunnels.funnelHealthCheck(S.cf.url, cfg.entrances.cloudflared.apiKey) : { ok: false, reason: 'no-url' };
        S.health.cloudflared = { ...h, url: S.cf.url, at: Date.now() };
      }
      S.health.at = Date.now();
    } catch (e) { log(`[health] ${e.message}`); }
  }
  async function healthLoop() {
    if (changingEntrances || healthJob) return;
    healthJob = checkHealth();
    try { await healthJob; } finally { healthJob = null; }
  }

  // ---------- 一键安装作业 ----------
  async function runInstall(input) {
    if (changingEntrances || prerequisites.busy()) throw Object.assign(new Error('安装、登录或入口操作进行中，请等待完成'), { status: 409 });
    validateInstall(input);
    changingEntrances = true;
    const steps = [];
    const step = (name) => { const s = { name, status: 'running', detail: '' }; steps.push(s); return s; };
    const finish = (s, detail, ok = true) => { s.status = ok ? 'done' : 'error'; s.detail = detail || ''; log(`[install] ${s.name}: ${s.status} ${s.detail}`); };

    S.install = { steps, done: false, error: null, startedAt: Date.now() };
    // 失败时恢复的非入口设置。入口另行处理：保持与 Tailscale / cloudflared 的真实状态一致。
    const snapshot = structuredClone({ apiKey: cfg.apiKey, verify: cfg.verify, backends: cfg.backends, defaultBackend: cfg.defaultBackend,
      modelRoutes: cfg.modelRoutes, modelServices: cfg.modelServices, defaultModelId: cfg.defaultModelId });
    try {
      if (healthJob) await healthJob;
      // 1. 检测
      let s = step('环境检测'); const det = await detect.detectAll(); S.detectCache = det;
      finish(s, `tailscale:${det.tailscale.installed ? '✓' : '✗'} ollama:${det.ollama.installed ? '✓' : '✗'}`);

      // 2. API Key
      s = step('生成访问密钥');
      cfg.verify.verifiedAt = null; cfg.verify.armed = false;
      if (input.apiKey && /^sk-[\w-]{8,}$/.test(input.apiKey)) cfg.apiKey = input.apiKey;
      finish(s, '已配置');

      // 3. 后端
      s = step('配置模型后端');
      if (input.preserveModels === true) {
        if (!cfg.modelServices.some(m => m.enabled)) throw new Error('请先在模型服务中添加并启用一个模型');
      } else {
      const retained = input.preserveBackends === true ? cfg.backends.filter(b => !input.backends?.some(next => next.name === b.name)) : [];
      cfg.backends = [];
      if (input.backends && input.backends.length) {
        cfg.backends = [...retained, ...input.backends];
      } else if (retained.length) {
        cfg.backends = retained;
      } else if (det.ollama.running && det.ollama.models.length) {
        cfg.backends.push({ name: 'local-ollama', type: 'ollama', host: '127.0.0.1', port: 11434, numCtx: 16384, models: det.ollama.models.map(m => m.name) });
      } else {
        finish(s, '未找到可用模型后端（本机 Ollama 未运行或无模型，且未添加远程后端）', false);
        throw new Error('无可用后端');
      }
      cfg.defaultBackend = [...cfg.backends].reverse().find(b => (b.models || []).includes(input.defaultModel))?.name || cfg.backends[0].name;
      cfg.modelRoutes = {};
      if (input.defaultModel) cfg.modelRoutes[input.defaultModel] = cfg.defaultBackend;
      delete cfg.modelServices;
      migrateModels(cfg);
      }
      finish(s, cfg.backends.map(b => b.name).join(', '));

      // 4. Tailscale Funnel
      if (input.entrances && input.entrances.tailscale) {
        s = step('配置 Tailscale Funnel');
        if (!det.tailscale.installed) { finish(s, '未安装 Tailscale，请先安装（官网下载）', false); throw new Error('tailscale 未安装'); }
        if (!det.tailscale.logged) { finish(s, 'Tailscale 未登录，请点击页面中的「登录 Tailscale」后重试', false); throw new Error('tailscale 未登录'); }
        const publicPort = input.publicPort || cfg.entrances.tailscale.publicPort || 8443;
        const previous = cfg.entrances.tailscale;
        const portChanged = !!(previous.url && previous.publicPort && previous.publicPort !== publicPort);
        if (portChanged) {
          await tunnels.funnelOff(cfg.ports.proxy, previous.publicPort);
          cfg.entrances.tailscale = { enabled: false, url: '', publicPort: previous.publicPort };
        }
        // 原本就在同一端口启用的入口，失败时保持原样；否则撤销本次创建的映射，不留下无人管理的公网转发。
        const keepOnFailure = !portChanged && previous.enabled === true;
        const fail = async (detail, error) => {
          if (!keepOnFailure) {
            try { await tunnels.funnelOff(cfg.ports.proxy, publicPort); }
            catch (e) { log(`[install] 撤销本次创建的 Funnel 映射失败: ${e.message}`); detail += '；本次创建的公网映射未能撤销，请检查 Tailscale'; }
            cfg.entrances.tailscale.enabled = false;
          }
          finish(s, detail, false); throw error;
        };
        // 鉴权门先放行自检。
        cfg.entrances.tailscale.enabled = true;
        let url;
        try { url = await tunnels.funnelSet(cfg.ports.proxy, publicPort); }
        catch (e) { await fail(`Funnel 配置失败: ${e.message}`, e); }
        if (!url) await fail('未能获取 ts.net 域名', new Error('no dns name'));
        const h = await tunnels.funnelHealthCheck(url, cfg.apiKey);
        if (!h.ok) await fail(`Funnel 本机自检失败: ${h.reason}`, new Error('funnel unhealthy'));
        cfg.entrances.tailscale = { enabled: true, url, publicPort };
        S.tailscaleRestorePending = false;
        finish(s, url);
      } else {
        s = step('关闭 Tailscale 公网入口');
        if (cfg.entrances.tailscale.enabled || cfg.entrances.tailscale.url) await tunnels.funnelOff(cfg.ports.proxy, cfg.entrances.tailscale.publicPort || 8443);
        cfg.entrances.tailscale.enabled = false; cfg.entrances.tailscale.url = ''; S.health.tailscale = null; S.tailscaleRestorePending = false;
        finish(s, '已撤销公网映射');
      }

      // 5. cloudflared
      if (input.entrances && input.entrances.cloudflared) {
        s = step('启动 Cloudflare 隧道');
        if (!det.cloudflared.installed) {
          finish(s, '未安装 cloudflared；已给出下载指引', false); throw new Error('cloudflared 未安装');
        }
        cfg.entrances.cloudflared.privacyAccepted = true;
        const wasEnabled = cfg.entrances.cloudflared.enabled === true;
        const url = await S.cf.start(cfg.ports.cloudflareProxy);
        cfg.entrances.cloudflared.enabled = true;
        cfg.entrances.cloudflared.url = url;
        const h = await tunnels.funnelHealthCheck(url, cfg.entrances.cloudflared.apiKey);
        if (!h.ok) {
          // 新启用的隧道自检失败就停掉，不留下仍在运行却显示失败的公网入口；原已启用的交给巡检维护。
          if (!wasEnabled) { await S.cf.stop(); cfg.entrances.cloudflared.enabled = false; cfg.entrances.cloudflared.url = ''; }
          finish(s, `Cloudflare 自检失败: ${h.reason}`, false);
          throw new Error(`Cloudflare 自检失败: ${h.reason}`);
        }
        finish(s, `${url}（仅非流式；内容对 Cloudflare 可见）`);
      } else { await S.cf.stop(); cfg.entrances.cloudflared.enabled = false; cfg.entrances.cloudflared.url = ''; S.health.cloudflared = null; }

      // 6. 落盘
      s = step('保存配置并生效');
      cfg.installedAt = Date.now();
      config.save(cfg);
      finish(s, '完成');
      S.install.done = true; S.install.error = null;
    } catch (e) {
      if (S.install) { S.install.done = true; S.install.error = e.message; }
      // 恢复 Key、后端、模型与验证状态；入口保留已完成操作的真实状态，避免失败后 UI 声称已关闭。
      Object.assign(cfg, snapshot);
      try { config.save(cfg); } catch (saveError) { log(`配置保存失败: ${saveError.message}`); }
    } finally {
      changingEntrances = false;
    }
  }

  function validateInstall(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw Object.assign(new Error('安装参数必须为对象'), { status: 400 });
    try {
      validateBackends(input.backends || []);
      if (input.entrances && (typeof input.entrances !== 'object' || Array.isArray(input.entrances) || Object.values(input.entrances).some(v => typeof v !== 'boolean'))) throw new Error('入口开关必须为布尔值');
      if (input.publicPort != null && ![443, 8443, 10000].includes(input.publicPort)) throw new Error('Funnel 端口仅允许 443、8443、10000');
      if (input.apiKey != null && (typeof input.apiKey !== 'string' || !/^sk-[\w-]{8,}$/.test(input.apiKey) || input.apiKey === cfg.entrances.cloudflared.apiKey)) throw new Error('密钥非法或与另一入口重复');
      if (input.entrances?.cloudflared && input.cloudflareConsent !== true && cfg.entrances.cloudflared.privacyAccepted !== true) throw new Error('启用 Cloudflare 前须明确确认：内容和密钥对 Cloudflare 可见，Quick Tunnel 不支持 SSE 流式对话');
    } catch (e) { e.status = 400; throw e; }
  }

  // ---------- UI HTTP 服务 ----------
  const ui = http.createServer(async (req, res) => {
    try { await handleUi(req, res); }
    catch (e) {
      log(`[ui-error] ${req.method} ${req.url}: ${e.message}`);
      if (!res.headersSent) { res.writeHead(e.status || 500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); }
      try { res.end(JSON.stringify({ error: e.message })); } catch {}
    }
  });

  async function handleUi(req, res) {
    const u = new URL(req.url, 'http://x');
    // 禁止被其他网页嵌入（防点击劫持），不依赖浏览器是否发送 Sec-Fetch-Site。
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('content-security-policy', "frame-ancestors 'none'");
    res.setHeader('x-content-type-options', 'nosniff');
    const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };

    // ---- 本地管理接口防护：Host 白名单（防 DNS rebinding）+ 浏览器来源校验（防 CSRF）----
    const allowedHosts = new Set([`127.0.0.1:${cfg.ports.ui}`, `localhost:${cfg.ports.ui}`, `[::1]:${cfg.ports.ui}`]);
    const host = (req.headers.host || '').toLowerCase();
    if (!allowedHosts.has(host)) {
      log(`[ui-block] 非法 Host: ${host || '(空)'}`);
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'forbidden host' }));
      return;
    }
    const secFetchSite = req.headers['sec-fetch-site'];
    const origin = req.headers['origin'];
    if (secFetchSite === 'cross-site' || (origin && !new Set([...allowedHosts].map(h => `http://${h}`)).has(origin))) {
      log(`[ui-block] 跨站请求被拒: origin=${origin || '-'} sfs=${secFetchSite || '-'}`);
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'cross-site request blocked' }));
      return;
    }
    if (req.method !== 'GET' && String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json') {
      res.writeHead(415, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'content-type must be application/json' }));
      return;
    }

    if (u.pathname === '/' || u.pathname === '/index.html') {
      // 版本号唯一来源为 package.json；页面中的 __VERSION__ 用于静态资源缓存刷新。
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8').replaceAll('__VERSION__', VERSION));
      return;
    }
    if (u.pathname === '/app.js' || u.pathname === '/bootstrap.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); res.end(fs.readFileSync(path.join(__dirname, 'public', u.pathname.slice(1)))); return; }
    if (u.pathname === '/style.css') { res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' }); res.end(fs.readFileSync(path.join(__dirname, 'public', 'style.css'))); return; }
    const imageType = { '/logo.png': 'image/png', '/favicon.ico': 'image/x-icon' }[u.pathname];
    if (imageType) {
      res.writeHead(200, { 'content-type': imageType });
      res.end(fs.readFileSync(path.join(__dirname, 'public', u.pathname.slice(1))));
      return;
    }

    if (u.pathname === '/api/status' && req.method === 'GET') {
      json(200, {
        installed: !!cfg.installedAt,
        detect: S.detectCache,
        health: S.health,
        alerts: S.alerts.slice(0, 5),
        verify: { armed: cfg.verify.armed, verifiedAt: cfg.verify.verifiedAt },
        imaCard: imaCard(),
        stats: S.stats,
        install: S.install,
        prerequisites: prerequisites.snapshot(),
        backends: cfg.backends.map(b => ({ name: b.name, type: b.type, models: b.models || [] })),
        models: viewModels(cfg),
        defaultModelId: cfg.defaultModelId,
        entrances: { tailscale: { enabled: cfg.entrances.tailscale.enabled }, cloudflared: { enabled: cfg.entrances.cloudflared.enabled, privacyAccepted: cfg.entrances.cloudflared.privacyAccepted } },
        version: VERSION
      });
      return;
    }
    if (/^\/api\/models\/(save|delete|default|toggle|test)$/.test(u.pathname) && req.method === 'POST') {
      const input = await readJson(req);
      if (!input || typeof input !== 'object' || Array.isArray(input)) { json(400, { error: '模型配置必须是对象' }); return; }
      if (changingEntrances) { json(409, { error: '入口配置正在进行，请等待完成' }); return; }
      const action = u.pathname.split('/').pop();
      if (action === 'test') {
        if (testingModel) { json(409, { error: '模型测试正在进行，请稍候' }); return; }
        let backend;
        try {
          if (input.saved === true) {
            const m = cfg.modelServices.find(m => m.id === input.id);
            if (!m) throw new Error('模型已不存在');
            backend = { ...cfg.backends.find(b => b.name === m.backendName), model: m.model };
          } else backend = prepareModel(cfg, input).backend;
        } catch (e) { json(400, { error: e.message }); return; }
        testingModel = true;
        try { json(200, await testModel(backend)); } finally { testingModel = false; }
      } else {
        let next; try { next = changeModels(cfg, action, input); } catch (e) { json(400, { error: e.message }); return; }
        config.save(next); Object.assign(cfg, next);
        json(200, { models: viewModels(cfg), defaultModelId: cfg.defaultModelId });
      }
      return;
    }
    if (u.pathname === '/api/detect' && req.method === 'POST') {
      S.detectCache = await detect.detectAll();
      json(200, S.detectCache);
      return;
    }
    if (u.pathname === '/api/prerequisites/install' && req.method === 'POST') {
      const input = await readJson(req);
      if (changingEntrances) { json(409, { error: '入口配置正在进行，请等待完成' }); return; }
      json(202, prerequisites.startInstall(input));
      return;
    }
    if (u.pathname === '/api/install' && req.method === 'POST') {
      const body = await readBody(req);
      let input; try { input = JSON.parse(body); } catch { json(400, { error: 'bad json' }); return; }
      validateInstall(input);
      if (changingEntrances || prerequisites.busy()) { json(409, { error: '安装、登录或入口操作进行中，请等待完成' }); return; }
      runInstall(input).catch(e => log(`安装失败: ${e.message}`));
      json(200, { started: true });
      return;
    }
    if (u.pathname === '/api/verify/arm' && req.method === 'POST') { armVerify(); json(200, { ok: true }); return; }
    if (u.pathname === '/api/key/rotate' && req.method === 'POST') {
      if (changingEntrances) { json(409, { error: '入口操作进行中，请完成后轮换密钥' }); return; }
      const body = await readJson(req, '{}');
      if (changingEntrances) { json(409, { error: '入口操作进行中，请等待完成' }); return; }
      const which = body?.which || 'tailscale';
      if (!['tailscale', 'cloudflared'].includes(which)) { json(400, { error: 'which?' }); return; }
      const previous = which === 'tailscale' ? cfg.apiKey : cfg.entrances.cloudflared.apiKey;
      const previousVerifiedAt = cfg.verify.verifiedAt;
      const key = config.genKey();
      if (which === 'tailscale') cfg.apiKey = key; else cfg.entrances.cloudflared.apiKey = key;
      cfg.verify.verifiedAt = null;
      try { config.save(cfg); } catch (e) { if (which === 'tailscale') cfg.apiKey = previous; else cfg.entrances.cloudflared.apiKey = previous; cfg.verify.verifiedAt = previousVerifiedAt; throw e; }
      alert('key-rotated', 'API Key 已轮换，请在 ima 中更新 API Key');
      json(200, { which, apiKey: key });
      return;
    }
    if (u.pathname === '/api/logs' && req.method === 'GET') { json(200, { lines: LOG_LINES.slice(-200) }); return; }
    if (u.pathname === '/api/ts-login' && req.method === 'POST') {
      if (changingEntrances) { json(409, { error: '入口配置正在进行，请等待完成' }); return; }
      json(202, prerequisites.startLogin());
      return;
    }
    if (u.pathname === '/api/entrance/restart' && req.method === 'POST') {
      const body = await readJson(req, '{}');
      if (!['tailscale', 'cloudflared'].includes(body?.which)) { json(400, { error: 'which?' }); return; }
      if (!cfg.entrances[body.which].enabled) { json(409, { error: '入口已停用，请在安装设置中明确启用' }); return; }
      if (changingEntrances || prerequisites.busy()) { json(409, { error: '安装、登录或入口操作进行中，请等待完成' }); return; }
      changingEntrances = true;
      try {
        if (healthJob) await healthJob;
        if (body.which === 'cloudflared') {
          const url = await S.cf.start(cfg.ports.cloudflareProxy);
          if (url !== cfg.entrances.cloudflared.url) { cfg.entrances.cloudflared.url = url; config.save(cfg); }
          json(200, { url });
        } else if (body.which === 'tailscale') {
          const url = await tunnels.funnelSet(cfg.ports.proxy, cfg.entrances.tailscale.publicPort || 8443);
          S.tailscaleRestorePending = false;
          cfg.entrances.tailscale.url = url; config.save(cfg); json(200, { url });
        }
      } finally { changingEntrances = false; }
      return;
    }
    res.writeHead(404); res.end('not found');
  }

  // 读取并解析 JSON 正文：正文过大/超时保留 413/408，只有解析失败才返回 400。
  async function readJson(req, fallback = '') {
    const text = await readBody(req);
    try { return JSON.parse(text || fallback); }
    catch { throw Object.assign(new Error('bad json'), { status: 400 }); }
  }
  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = []; let size = 0, failed = false;
      // 先让调用方写出 408/413 响应，再断开仍在上传的连接；立即 destroy 会让客户端只看到连接被重置。
      const fail = (message, status) => {
        failed = true; done(); chunks.length = 0;
        reject(Object.assign(new Error(message), { status }));
        setTimeout(() => req.destroy(), 1000).unref();
      };
      const timer = setTimeout(() => fail('请求正文超时', 408), 10000);
      const done = () => clearTimeout(timer);
      req.on('data', d => { if (failed) return; size += d.length; if (size > 65536) fail('管理请求超过 64KB', 413); else chunks.push(d); });
      req.on('end', () => { done(); resolve(Buffer.concat(chunks).toString('utf8')); });
      req.on('error', e => { done(); reject(e); }); req.on('aborted', () => { done(); reject(new Error('请求已断开')); });
    });
  }

  // ---------- 启动 ----------
  async function start() {
    if (!require('./lib/runtime').isSupportedRuntime()) throw new Error('Node 运行时缺少安全更新，请使用内嵌运行时或升级 Node（详见 package.json）');
    const bind = (server, port) => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
    });
    await bind(proxyServer, cfg.ports.proxy);
    log(`代理已启动 127.0.0.1:${cfg.ports.proxy}`);
    await bind(cloudflareProxy, cfg.ports.cloudflareProxy);
    await bind(ui, cfg.ports.ui);
    log(`管理页 http://127.0.0.1:${cfg.ports.ui}`);
    // 确认端口属于本实例后保存迁移，避免第二实例覆盖运行中的配置。
    config.save(cfg);
    if (cfg.migrationNotice) { alert('key-migrated', cfg.migrationNotice); delete cfg.migrationNotice; config.save(cfg); }

    S.detectCache = await detect.detectAll();

    if (cfg.installedAt) { // 已安装：恢复运行态
      // 开机自启时 tailscaled 可能尚未就绪：入口恢复失败不能拖垮管理页和代理。
      if (cfg.entrances.tailscale.enabled) {
        try { await tunnels.funnelSet(cfg.ports.proxy, cfg.entrances.tailscale.publicPort || 8443); }
        catch (e) { S.tailscaleRestorePending = true; alert('funnel-restore', `Tailscale 入口暂未恢复（${e.message}），巡检时会自动重试`); }
      } else if (cfg.entrances.tailscale.url) {
        // 撤销失败时保留 url，下次启动或再次保存设置时重试。
        try { await tunnels.funnelOff(cfg.ports.proxy, cfg.entrances.tailscale.publicPort || 8443); cfg.entrances.tailscale.url = ''; }
        catch (e) { alert('funnel-off-failed', `未能撤销已停用的 Tailscale 公网映射（${e.message}），下次启动会重试，也可在设置中再次保存`); }
      }
      if (cfg.entrances.cloudflared.enabled && !cfg.entrances.cloudflared.privacyAccepted) { cfg.entrances.cloudflared.enabled = false; alert('cf-consent', '旧版 Cloudflare 入口已暂停，请在设置中确认内容可见和流式限制后启用'); }
      if (cfg.entrances.cloudflared.enabled) {
        try { const url = await S.cf.start(cfg.ports.cloudflareProxy); if (url && url !== cfg.entrances.cloudflared.url) { cfg.entrances.cloudflared.url = url; alert('url-changed', `Cloudflare 入口已变更为 ${url}，请在 ima 中更新`); } } catch (e) { log(`cloudflared 恢复失败: ${e.message}`); }
      }
      config.save(cfg);
      log('已恢复安装配置');
    }
    healthTimer = setInterval(healthLoop, 30000); healthLoop();
  }
  async function close() {
    clearInterval(healthTimer);
    await prerequisites.close();
    if (healthJob) await healthJob;
    await S.cf.stop();
    await Promise.all([ui, proxyServer, cloudflareProxy].map(server => new Promise(resolve => { server.closeAllConnections(); if (server.listening) server.close(resolve); else resolve(); })));
  }
  return { cfg, state: S, ui, proxyServer, cloudflareProxy, start, close, runInstall, healthLoop };
}

module.exports = { createHub };
if (require.main === module) {
  (async () => {
    // Take the lock before loading/migrating configuration or opening any proxy.
    const lock = await require('./lib/single-instance').acquireInstance(process.env.HUB_ENV === 'dev' ? 18078 : 18079);
    if (!lock) { console.log('ImaLocalHub 已在运行，复用现有实例。'); return; }
    let hub;
    const shutdown = async () => { try { if (hub) await hub.close(); } finally { lock.close(); } };
    process.once('SIGTERM', shutdown); process.once('SIGINT', shutdown);
    try { hub = createHub(); await hub.start(); }
    catch (e) { await shutdown(); throw e; }
  })().catch(e => { console.error(`启动失败: ${e.message}`); process.exitCode = 1; });
}
