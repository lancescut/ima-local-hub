'use strict';
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { validateBackend } = require('./backends');
const ollamaUrl = b => {
  let host = b.host || '127.0.0.1'; if (host.includes(':') && !host.startsWith('[')) host = `[${host}]`;
  return `http://${host}:${b.port || 11434}/api/chat`;
};

function chatUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) throw new Error('请填写有效的内网 URL（最多 2048 字符）');
  let u; try { u = new URL(String(value).trim()); } catch { throw new Error('请填写有效的内网 URL'); }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) throw new Error('URL 仅支持 HTTP(S)，请勿包含用户名、密码、查询或片段');
  u.pathname = u.pathname.replace(/\/+$/, '');
  if (!u.pathname || u.pathname === '/') u.pathname = '/v1/chat/completions';
  else if (/\/v1$/.test(u.pathname)) u.pathname += '/chat/completions';
  return u.href;
}

// Retain every legacy backend and credential. Preserve existing public route winners.
function migrateModels(cfg) {
  if (Array.isArray(cfg.modelServices)) return cfg;
  cfg.modelServices = [];
  const used = new Set();
  const add = (b, upstream, alias) => {
    if (!upstream || !alias || used.has(alias)) return;
    used.add(alias);
    cfg.modelServices.push({ id: 'm-' + crypto.randomUUID(), name: alias, model: b.model || upstream,
      publicId: alias, backendName: b.name, enabled: true });
  };
  for (const [alias, name] of Object.entries(cfg.modelRoutes || {})) {
    const b = cfg.backends.find(b => b.name === name); if (b) add(b, alias, alias);
  }
  const ordered = [...cfg.backends].sort((a, b) => Number(b.name === cfg.defaultBackend) - Number(a.name === cfg.defaultBackend));
  for (const b of ordered) for (const model of b.models || (b.model ? [b.model] : [])) {
    if (cfg.modelServices.some(m => m.backendName === b.name && m.model === (b.model || model))) continue;
    let alias = model, n = 2; while (used.has(alias)) alias = `${model}-${n++}`;
    add(b, model, alias);
  }
  cfg.defaultModelId = cfg.modelServices.find(m => m.backendName === cfg.defaultBackend)?.id || cfg.modelServices[0]?.id || '';
  return cfg;
}
function viewModels(cfg) {
  return (cfg.modelServices || []).map(m => {
    const b = cfg.backends.find(b => b.name === m.backendName) || {};
    return { ...m, type: b.type, url: b.type === 'ollama' ? ollamaUrl(b) : (b.url || '').replace(/\/$/, '') + (b.path || '/v1/chat/completions'),
      hasApiKey: !!b.apiKey, allowInsecureHttp: b.allowInsecureHttp === true, isDefault: cfg.defaultModelId === m.id };
  });
}
function originOf(url) { try { return new URL(url).origin; } catch { return null; } }
function text(value, label, max = 256) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw new Error(`${label}不能为空，且不能包含控制字符`);
  return value.trim();
}
function prepareModel(cfg, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('模型配置必须是对象');
  const old = input.id ? cfg.modelServices.find(m => m.id === input.id) : null;
  if (!old && cfg.modelServices.length >= 128) throw new Error('最多可保存 128 个模型');
  if (input.enabled != null && typeof input.enabled !== 'boolean') throw new Error('启用状态必须为布尔值');
  if (input.id && !old) throw new Error('模型已不存在，请刷新后重试');
  const previous = old && cfg.backends.find(b => b.name === old.backendName);
  const id = old?.id || 'm-' + crypto.randomUUID();
  const model = text(input.model, '内网模型 ID');
  const publicId = text(input.publicId || model, 'ima 模型 ID');
  if (cfg.modelServices.some(m => m.id !== id && m.publicId === publicId)) throw new Error('ima 模型 ID 已存在，请为此模型填写不同的对外 ID');
  const type = input.type || 'openai';
  const b = { ...(previous?.type === type ? previous : {}), name: 'model-' + id.slice(2), managedModel: true, type, model, models: [publicId] };
  if (type === 'ollama') Object.assign(b, { host: previous?.host || '127.0.0.1', port: previous?.port || 11434, numCtx: previous?.numCtx || 16384, think: previous?.think || false });
  else {
    const u = new URL(chatUrl(input.url));
    // Key 留空表示沿用原 Key；但主机或端口变了时，原 Key 不能被悄悄发往新地址（包括「测试真实对话」）。
    if (!input.apiKey && input.clearApiKey !== true && previous?.apiKey && originOf(previous.url) !== u.origin) {
      throw new Error('内网地址的主机或端口已更换：为避免把原上游 Key 发到新地址，请重新填写上游 API Key，或勾选「清除已保存的上游 Key」');
    }
    Object.assign(b, { url: u.origin, path: u.pathname, allowInsecureHttp: input.allowInsecureHttp === true,
      apiKey: input.clearApiKey === true ? '' : input.apiKey || previous?.apiKey || '' });
  }
  validateBackend(b);
  return { service: { id, name: text(input.name || model, '显示名称', 80), model, publicId, backendName: b.name, enabled: input.enabled !== false }, backend: b };
}
function changeModels(cfg, action, input) {
  const next = structuredClone(cfg); migrateModels(next);
  const previousReferences = new Set(next.modelServices.map(m => m.backendName));
  if (action === 'save') {
    const { service, backend } = prepareModel(next, input);
    next.modelServices = next.modelServices.filter(m => m.id !== service.id).concat(service);
    next.backends = next.backends.filter(b => b.name !== backend.name).concat(backend);
    if (!next.defaultModelId && service.enabled) next.defaultModelId = service.id;
  } else {
    const m = next.modelServices.find(m => m.id === input.id);
    if (!m) throw new Error('模型已不存在，请刷新后重试');
    if (action === 'delete') next.modelServices = next.modelServices.filter(s => s.id !== m.id);
    else if (action === 'default') { if (!m.enabled) throw new Error('请先启用此模型'); next.defaultModelId = m.id; }
    else if (action === 'toggle') m.enabled = input.enabled === true;
    else throw new Error('未知模型操作');
  }
  // Retire a backend only after its last model has been explicitly edited/deleted.
  // Untouched legacy entries, including ones without a model list, stay intact.
  next.backends = next.backends.filter(b => (!b.managedModel && !previousReferences.has(b.name)) || next.modelServices.some(m => m.backendName === b.name));
  if (!next.modelServices.some(m => m.id === next.defaultModelId && m.enabled)) next.defaultModelId = next.modelServices.find(m => m.enabled)?.id || '';
  next.defaultBackend = next.modelServices.find(m => m.id === next.defaultModelId)?.backendName || '';
  next.modelRoutes = Object.fromEntries(next.modelServices.filter(m => m.enabled).map(m => [m.publicId, m.backendName]));
  return next;
}
function testModel(b, timeoutMs = 20000) {
  validateBackend(b);
  const url = b.type === 'ollama' ? new URL(ollamaUrl(b)) : new URL(b.url.replace(/\/$/, '') + (b.path || '/v1/chat/completions'));
  const body = JSON.stringify({ model: b.model, messages: [{ role: 'user', content: 'Reply with OK.' }], stream: false,
    ...(b.type === 'ollama' ? { think: false, options: { num_predict: 8 } } : { max_tokens: 8 }) });
  const started = Date.now();
  return new Promise(resolve => {
    let timer, done = false;
    const finish = result => { if (done) return; done = true; clearTimeout(timer); resolve({ ...result, elapsedMs: Date.now() - started }); };
    const req = (url.protocol === 'https:' ? https : http).request(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(b.apiKey ? { authorization: `Bearer ${b.apiKey}` } : {}) } }, res => {
      let data = '', size = 0;
      res.on('data', chunk => { size += chunk.length; if (size > 1024 * 1024) req.destroy(new Error('oversize')); else data += chunk; });
      res.on('error', () => finish({ ok: false, message: '模型响应中断，请重试' }));
      res.on('end', () => {
        if (res.statusCode !== 200) return finish({ ok: false, status: res.statusCode, message: [401, 403].includes(res.statusCode) ? '鉴权失败，请检查上游 API Key 和访问权限' : res.statusCode === 404 ? '地址或模型不存在，请检查完整 URL 和模型 ID' : `模型服务返回 HTTP ${res.statusCode}，请检查接口及模型参数` });
        let j; try { j = JSON.parse(data); } catch { return finish({ ok: false, message: '服务返回的内容不是有效的模型 JSON 响应' }); }
        const m = b.type === 'ollama' ? j?.message : j?.choices?.[0]?.message;
        const ok = !!m && (typeof m.content === 'string' && m.content.length > 0 || Array.isArray(m.tool_calls) && m.tool_calls.length > 0);
        finish({ ok, message: ok ? '真实对话测试成功，内网模型已返回响应' : '地址可达，但未收到有效模型回复；请检查接口类型或模型参数' });
      });
    });
    timer = setTimeout(() => req.destroy(new Error('timeout')), timeoutMs);
    req.on('error', e => finish({ ok: false, message: e.message === 'timeout' ? '测试超时，请确认模型运行状态或稍后重试'
      : e.message === 'oversize' ? '模型服务已响应，但内容超过 1MB，不像是聊天接口的回复；请检查 URL 是否指向 chat/completions'
      : '无法连接内网模型，请检查地址、端口、网络和证书' }));
    req.end(body);
  });
}
module.exports = { chatUrl, migrateModels, viewModels, prepareModel, changeModels, testModel };
