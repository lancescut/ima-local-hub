// 代理核心：公网入口 -> 鉴权 -> 探测秒回 -> 按后端类型翻译转发（Ollama原生/OpenAI透传）
// 能力: Bearer鉴权 / <阈值探测canned / 工具调用双向翻译 / think:false / num_ctx / SSE保活 / 断开即中止 / 请求日志
'use strict';
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { validateBackend } = require('./backends');

const PROBE_THRESHOLD = 600;      // 小于此体积视为腾讯校验探测
const KEEPALIVE_MS = 15000;
const MAX_BODY = 4 * 1024 * 1024; // 4MB 上限
const AUTH_FAIL_LIMIT = 30;       // 每窗口 401 次数上限（防公网暴破/刷噪）
const AUTH_FAIL_WINDOW_MS = 60_000;

function createProxy(cfg, hooks = {}) {
  const log = hooks.logger || (() => {});
  const onRequest = hooks.onRequest || null;   // (info) => void  验证闭环/统计
  const state = { lastRealRequestAt: 0, requestCount: 0 };

  // 常数时间密钥比较（防时序侧信道）
  function authOk(authHeader) {
    const key = hooks.getApiKey ? hooks.getApiKey() : cfg.apiKey;
    if (typeof key !== 'string' || !key) return false;
    const expected = Buffer.from(`Bearer ${key}`, 'utf8');
    const got = Buffer.from(authHeader || '', 'utf8');
    if (got.length !== expected.length) return false;
    return crypto.timingSafeEqual(got, expected);
  }
  // 有界滑动窗口；失败请求在读取正文前拒绝，日志和告警按窗口合并。
  const clock = hooks.now || Date.now;
  let failures = [], nextFailureLogAt = -Infinity, nextLimitLogAt = -Infinity, active = 0;
  function reject(req, res, status, message, extra = {}) {
    req.pause();
    res.writeHead(status, { 'content-type': 'application/json', connection: 'close', ...extra });
    res.end(JSON.stringify({ error: { message } }));
  }
  function handle(req, res) {
    const t0 = Date.now();
    state.requestCount++;
    if (hooks.isEnabled && !hooks.isEnabled()) { reject(req, res, 503, '入口已停用'); return; }
    if (!authOk(req.headers.authorization)) {
      const at = clock();
      failures = failures.filter(t => t > at - AUTH_FAIL_WINDOW_MS);
      const limited = failures.length >= AUTH_FAIL_LIMIT;
      if (!limited) failures.push(at);
      if (limited && at >= nextLimitLogAt) {
        nextLimitLogAt = at + AUTH_FAIL_WINDOW_MS;
        log('AUTH rate-limited: 60 秒内至少 30 次鉴权失败（后续日志已合并）');
        if (hooks.onAuthFailure) hooks.onAuthFailure({ limited: true, count: failures.length });
      } else if (!limited && at >= nextFailureLogAt) {
        nextFailureLogAt = at + AUTH_FAIL_WINDOW_MS;
        log('AUTH failed（本窗口重复失败日志已合并）');
      }
      const retry = limited ? Math.max(1, Math.ceil((failures[0] + AUTH_FAIL_WINDOW_MS - at) / 1000)) : 0;
      reject(req, res, limited ? 429 : 401, limited ? 'Too many failed attempts' : 'Invalid API key', limited ? { 'retry-after': String(retry) } : {});
      return;
    }
    if (active >= (hooks.maxInflight || 64)) { reject(req, res, 503, '代理繁忙，请稍后重试'); return; }
    active++;
    let released = false;
    const release = () => { if (!released) { released = true; active--; } };
    res.once('close', release);
    if (Number(req.headers['content-length']) > MAX_BODY) { reject(req, res, 413, 'payload too large'); return; }
    if (req.headers.expect === '100-continue') res.writeContinue();
    const chunks = []; let size = 0, rejected = false;
    const bodyTimer = setTimeout(() => { rejected = true; chunks.length = 0; reject(req, res, 408, 'request body timeout'); }, hooks.bodyTimeoutMs || 30000);
    bodyTimer.unref();
    const cleanup = () => clearTimeout(bodyTimer);
    req.once('aborted', cleanup); req.once('error', cleanup); res.once('close', cleanup);
    req.on('data', c => {
      if (rejected) return;
      size += c.length;
      if (size > MAX_BODY) { rejected = true; chunks.length = 0; cleanup(); reject(req, res, 413, 'payload too large'); }
      else chunks.push(c);
    });
    req.on('end', () => {
      cleanup();
      if (rejected) return;
      const body = Buffer.concat(chunks);
      log(`${req.method} ${req.url.split('?')[0].slice(0, 128)} ${body.length}B auth=OK`);
      if (req.method === 'GET' && req.url.includes('/models')) { backendListModels(cfg, res, log); return; }
      if (req.url.includes('/chat/completions') && req.method === 'POST') {
        if (Array.isArray(cfg.modelServices)) {
          let j; try { j = JSON.parse(body); } catch { reject(req, res, 400, 'bad json'); return; }
          if (!j || typeof j !== 'object' || Array.isArray(j)) { reject(req, res, 400, '请求体必须是 JSON 对象'); return; }
          if (!pickBackend(cfg, j.model)) { reject(req, res, 404, '模型 ID 不存在或已停用，请检查 ima 中填写的模型 ID'); return; }
        }
        if (hooks.allowStreaming === false) {
          try { if (JSON.parse(body).stream) { reject(req, res, 422, 'Cloudflare Quick Tunnel 不支持 SSE 流式对话，请使用 Tailscale 或另行配置 named tunnel'); return; } } catch {}
        }
        if (onRequest) try { onRequest({ method: req.method, url: req.url, authOk: true, size: body.length, t0 }); } catch {}
        // Preserve the old probe compatibility for migrated backends only. A newly
        // configured model must answer short conversations too, not a canned "ok".
        const managed = Array.isArray(cfg.modelServices) && pickBackend(cfg, JSON.parse(body).model)?.managedModel;
        if (!managed && body.length > 0 && body.length < PROBE_THRESHOLD) return sendCanned(res, body, log);
        try { return forwardChat(cfg, req, res, body, log, state); }
        catch (e) { log(`upstream configuration error: ${e.message}`); if (!res.headersSent) { res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: e.message } })); } else res.destroy(); return; }
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"not found"}}');
    });
  }
  const server = http.createServer(handle);
  server.on('checkContinue', handle);
  server.maxConnections = 128;
  server.headersTimeout = 10000;
  server.requestTimeout = 30000;
  server.keepAliveTimeout = 5000;
  server.state = state;
  return server;
}

// ---------- 后端选择 ----------
function pickBackend(cfg, model) {
  if (Array.isArray(cfg.modelServices)) {
    const service = cfg.modelServices.find(m => m.enabled && (model ? m.publicId === model : m.id === cfg.defaultModelId));
    const backend = service && cfg.backends.find(b => b.name === service.backendName);
    return backend ? { ...backend, model: service.model } : null;
  }
  const name = cfg.modelRoutes && cfg.modelRoutes[model];
  const list = cfg.backends || [];
  return list.find(b => b.name === name) || list.find(b => b.name === cfg.defaultBackend) || list[0] || null;
}

function backendListModels(cfg, res, log) {
  if (Array.isArray(cfg.modelServices)) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: cfg.modelServices.filter(m => m.enabled).map(m => ({ id: m.publicId, object: 'model', owned_by: 'ImaLocalHub' })) })); return;
  }
  const b = pickBackend(cfg, null);
  if (!b) { res.writeHead(502); res.end('{"error":{"message":"no backend"}}'); return; }
  let up;
  try { up = upstreamReq(b, '/v1/models', 'GET', b.apiKey ? { authorization: `Bearer ${b.apiKey}` } : null, r => {
    res.writeHead(r.statusCode, r.headers); r.pipe(res);
    r.on('error', () => res.destroy()); r.on('aborted', () => res.destroy());
  }); } catch (e) { res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: e.message } })); return; }
  res.on('close', () => { if (!res.writableEnded) up.destroy(); });
  up.on('error', e => { log(`models upstream error ${e.message}`); if (!res.headersSent) { res.writeHead(502); res.end(); } else res.destroy(); });
  up.end();
}

// ---------- 探测秒回 ----------
function sendCanned(res, body, log) {
  let model = 'proxy', stream = false;
  try { const j = JSON.parse(body.toString('utf8')); model = j.model || model; stream = !!j.stream; } catch {}
  const cb = base(model);
  if (stream) {
    res.writeHead(200, sseHeaders());
    sse(res, { ...cb, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });
    sse(res, { ...cb, choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] });
    sse(res, { ...cb, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    res.write('data: [DONE]\n\n'); res.end();
  } else {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'chatcmpl-hub', object: 'chat.completion', created: now(), model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  }
  log(`canned probe stream=${stream}`);
}

// ---------- 真实聊天 ----------
function forwardChat(cfg, req, res, body, log, state) {
  let j; try { j = JSON.parse(body.toString('utf8')); } catch { res.writeHead(400); res.end('{"error":{"message":"bad json"}}'); return; }
  const model = j.model || '';
  const b = pickBackend(cfg, model);
  if (!b) { res.writeHead(502); res.end('{"error":{"message":"no backend configured"}}'); return; }
  validateBackend(b);
  const stream = !!j.stream;
  const wantUsage = !!(j.stream_options && j.stream_options.include_usage);
  const maxTok = j.max_tokens || j.max_completion_tokens;

  const t0 = Date.now();
  const KA_MS = cfg.keepaliveMs || KEEPALIVE_MS;
  const modelName = model || 'model';
  let payload, upPath, upHeaders;
  if (b.type === 'ollama') {
    const native = { model: b.model || model || 'default', stream, think: b.think === true, keep_alive: b.keepAlive || '60m',
      messages: toNativeMessages(j.messages), options: { num_ctx: b.numCtx || 16384 } };
    if (maxTok) native.options.num_predict = maxTok;
    if (j.temperature != null) native.options.temperature = j.temperature;
    // OpenAI 采样参数对应到 Ollama options，不再静默丢弃。
    for (const [from, to] of [['top_p', 'top_p'], ['seed', 'seed'], ['frequency_penalty', 'frequency_penalty'], ['presence_penalty', 'presence_penalty']]) {
      if (typeof j[from] === 'number') native.options[to] = j[from];
    }
    if (j.stop != null) native.options.stop = [].concat(j.stop).filter(s => typeof s === 'string');
    if (j.response_format?.type === 'json_object') native.format = 'json';
    else if (j.response_format?.type === 'json_schema' && j.response_format.json_schema?.schema) native.format = j.response_format.json_schema.schema;
    if (Array.isArray(j.tools) && j.tools.length) native.tools = j.tools;
    payload = Buffer.from(JSON.stringify(native));
    upPath = '/api/chat'; upHeaders = { 'content-type': 'application/json' };
  } else { // openai 透传：忠实转发（上游快，无需保活，也不提前提交响应头）
    payload = b.model ? Buffer.from(JSON.stringify({ ...j, model: b.model })) : body;
    upPath = (b.path || '/v1/chat/completions');
    upHeaders = { 'content-type': 'application/json' };
    if (b.apiKey) upHeaders['authorization'] = `Bearer ${b.apiKey}`;
  }

  const isOllama = b.type === 'ollama';
  let ka = null, gotPayload = false, toolCallSeen = false, gone = false, usage = null, upReq = null;

  if (isOllama && stream) { // 慢预填充场景：立即回响应头+role块，prefill 期间心跳防中间层掐线
    res.writeHead(200, sseHeaders());
    sse(res, { ...base(modelName), choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });
    ka = setInterval(() => { if (!res.writableEnded) sse(res, { ...base(modelName), choices: [{ index: 0, delta: {}, finish_reason: null }] }); }, KA_MS);
  }
  const stopKA = () => { if (ka) { clearInterval(ka); ka = null; } };
  const onGone = () => {
    if (res.writableEnded) return; // 正常完成后触发的一次 close 不是断开
    gone = true; stopKA();
    try { upReq && upReq.destroy(); } catch {}
    log(`client disconnected at +${((Date.now() - t0) / 1000).toFixed(1)}s -> upstream aborted`);
  };
  res.on('close', onGone); req.on('aborted', onGone);

  upReq = upstreamReq(b, upPath, 'POST', upHeaders, upRes => {
    if (!isOllama) {
      res.writeHead(upRes.statusCode, upRes.headers); upRes.pipe(res);
      upRes.on('error', () => res.destroy()); upRes.on('aborted', () => res.destroy());
      log(`openai passthrough ${upRes.statusCode}`); return;
    }

    if (!stream) {
      const chunks = []; let responseSize = 0;
      upRes.on('data', c => { responseSize += c.length; if (responseSize > MAX_BODY) { upReq.destroy(new Error('upstream response too large')); } else chunks.push(c); });
      upRes.on('error', () => { if (!res.writableEnded) res.destroy(); });
      upRes.on('aborted', () => { if (!res.writableEnded) res.destroy(); });
      upRes.on('end', () => {
        if (gone || res.writableEnded || res.destroyed) return;
        if (upRes.statusCode !== 200) { res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: `upstream returned ${upRes.statusCode}` } })); return; }
        let r;
        try { r = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { res.writeHead(502); res.end('{"error":{"message":"invalid upstream response"}}'); return; }
        const m = r.message || {}, tools = Array.isArray(m.tool_calls) ? toOpenAIToolCalls(m.tool_calls).map(({ index, ...tc }) => tc) : [];
        state.lastRealRequestAt = Date.now();
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: base(modelName).id, object: 'chat.completion', created: now(), model: modelName,
          choices: [{ index: 0, message: { role: 'assistant', content: m.content || '', ...(tools.length ? { tool_calls: tools } : {}) }, finish_reason: tools.length ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: r.prompt_eval_count || 0, completion_tokens: r.eval_count || 0, total_tokens: (r.prompt_eval_count || 0) + (r.eval_count || 0) } }));
      });
      return;
    }

    if (upRes.statusCode !== 200) {
      stopKA();
      const err = [];
      upRes.on('data', c => err.push(c));
      upRes.on('end', () => {
        log(`upstream ${upRes.statusCode}: ${Buffer.concat(err).toString('utf8').slice(0, 200)}`);
        if (!res.writableEnded) {
          sse(res, { ...base(modelName), choices: [{ index: 0, delta: { content: `[ImaLocalHub] 上游错误 ${upRes.statusCode}` }, finish_reason: null }] });
          sse(res, { ...base(modelName), choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
          res.write('data: [DONE]\n\n'); res.end();
        }
      });
      return;
    }

    // Ollama 原生 NDJSON -> OpenAI SSE
    // 由流内部的 StringDecoder 解码：多字节字符（如汉字）跨 TCP 块时不会被拆成乱码。
    upRes.setEncoding('utf8');
    let buf = '';
    upRes.on('data', c => {
      buf += c; let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
        if (!line) continue;
        let r; try { r = JSON.parse(line); } catch { continue; }
        const m = r.message || {};
        if (r.prompt_eval_count != null || r.eval_count != null) usage = { prompt_tokens: r.prompt_eval_count || 0, completion_tokens: r.eval_count || 0, total_tokens: (r.prompt_eval_count || 0) + (r.eval_count || 0) };
        if (m.content) {
          if (!gotPayload) { gotPayload = true; stopKA(); state.lastRealRequestAt = Date.now(); }
          sse(res, { ...base(modelName), choices: [{ index: 0, delta: { content: m.content }, finish_reason: null }] });
        }
        if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
          if (!gotPayload) { gotPayload = true; stopKA(); state.lastRealRequestAt = Date.now(); log(`tool_call: ${(m.tool_calls[0].function || {}).name}`); }
          toolCallSeen = true;
          sse(res, { ...base(modelName), choices: [{ index: 0, delta: { tool_calls: toOpenAIToolCalls(m.tool_calls) }, finish_reason: null }] });
        }
        if (r.done) finish(toolCallSeen ? 'tool_calls' : 'stop', usage);
      }
    });
    upRes.on('end', () => { if (!gone && !res.writableEnded) finish(toolCallSeen ? 'tool_calls' : 'stop', usage); });
    // 上游中途断开：明确告诉用户回答可能不完整，不把截断的内容当成正常结束。
    const interrupted = () => {
      stopKA();
      if (gone || res.writableEnded || res.destroyed) return;
      log('upstream stream interrupted');
      sse(res, { ...base(modelName), choices: [{ index: 0, delta: { content: '\n\n[ImaLocalHub] 上游连接中断，回答可能不完整' }, finish_reason: null }] });
      finish('stop', usage);
    };
    upRes.on('error', interrupted);
    upRes.on('aborted', interrupted);
    upRes.on('close', () => { if (!upRes.complete) interrupted(); });

    function finish(fr, u) {
      if (gone || res.writableEnded || res.destroyed) return;
      stopKA();
      sse(res, { ...base(modelName), choices: [{ index: 0, delta: {}, finish_reason: fr }] });
      if (wantUsage && u) sse(res, { ...base(modelName), choices: [], usage: u });
      res.write('data: [DONE]\n\n'); res.end();
      log(`done finish=${fr} out=${u ? u.completion_tokens : '?'} prefill=${u ? u.prompt_tokens : '?'}`);
    }
  });
  upReq.on('error', e => {
    stopKA();
    if (!res.writableEnded && !res.destroyed) {
      if (!res.headersSent) { res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'upstream connection failed' } })); }
      else if (!isOllama) res.destroy();
      else { sse(res, { ...base(modelName), choices: [{ index: 0, delta: { content: '[ImaLocalHub] 上游连接失败' }, finish_reason: null }] }); res.write('data: [DONE]\n\n'); res.end(); }
    }
    log(`upstream error ${e.message}`);
  });
  upReq.end(payload);
}

// ---------- OpenAI <-> Ollama 消息互转 ----------
function toNativeMessages(msgs) {
  const toolNames = new Map(); // tool_call_id -> 工具名，供 tool 结果回填 tool_name
  return (msgs || []).map(m => {
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      return { role: 'assistant', content: contentText(m.content),
        tool_calls: m.tool_calls.map(tc => {
          const name = tc.function && tc.function.name;
          if (tc.id && name) toolNames.set(tc.id, name);
          return { id: tc.id || 'call_' + crypto.randomBytes(6).toString('hex'),
            function: { name, arguments: parseArgs(tc.function && tc.function.arguments) } };
        }) };
    }
    if (m.role === 'tool') {
      const name = m.name || toolNames.get(m.tool_call_id);
      return { role: 'tool', content: contentText(m.content), ...(name ? { tool_name: name } : {}) };
    }
    const images = contentImages(m.content);
    return { role: m.role, content: contentText(m.content), ...(images.length ? { images } : {}) };
  });
}
// OpenAI 数组内容：文本片段按顺序拼接；不再把整个数组 JSON 字符串化后发给模型。
function contentText(c) {
  if (typeof c === 'string') return c;
  if (c == null) return '';
  if (Array.isArray(c)) return c.map(p => typeof p === 'string' ? p : p && p.type === 'text' ? String(p.text ?? '') : '').filter(Boolean).join('\n');
  return JSON.stringify(c);
}
// 仅支持内嵌的 base64 图片（data URL）；远程图片地址代理不会代为下载。
function contentImages(c) {
  if (!Array.isArray(c)) return [];
  return c.map(p => p && p.type === 'image_url' && (typeof p.image_url === 'string' ? p.image_url : p.image_url?.url))
    .map(url => typeof url === 'string' && /^data:image\/[\w.+-]+;base64,/.test(url) ? url.slice(url.indexOf(',') + 1) : null)
    .filter(Boolean);
}
function parseArgs(a) {
  if (typeof a === 'string') { try { return JSON.parse(a || '{}'); } catch { return {}; } }
  return a || {};
}
function toOpenAIToolCalls(tcs) {
  return (tcs || []).map((tc, i) => ({ index: (tc.function && tc.function.index) != null ? tc.function.index : i,
    id: tc.id || 'call_' + crypto.randomBytes(8).toString('hex'), type: 'function',
    function: { name: tc.function && tc.function.name, arguments: JSON.stringify((tc.function && tc.function.arguments) || {}) } }));
}

// ---------- 工具 ----------
function upstreamReq(b, upPath, method, headers, cb) {
  validateBackend(b);
  if (b.type === 'ollama') {
    const r = http.request({ host: b.host || '127.0.0.1', port: b.port || 11434, method, path: upPath, headers: headers || {}, timeout: 300000 }, cb);
    r.on('timeout', () => r.destroy(new Error('upstream idle timeout(300s)')));
    return r;
  }
  const u = new URL((b.url || '').replace(/\/$/, '') + upPath);
  const mod = u.protocol === 'https:' ? https : http;
  const opt = { hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || (u.protocol === 'https:' ? 443 : 80), method, path: u.pathname + u.search, headers: headers || {}, timeout: b.timeoutMs || 300000 };
  const r = mod.request(opt, cb);
  r.on('timeout', () => r.destroy(new Error('upstream idle timeout')));
  return r;
}
const sseHeaders = () => ({ 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
const sse = (res, obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n');
const base = model => ({ id: 'chatcmpl-hub-' + crypto.randomBytes(5).toString('hex'), object: 'chat.completion.chunk', created: now(), model });
const now = () => Math.floor(Date.now() / 1000);

module.exports = { createProxy, PROBE_THRESHOLD, toOpenAIToolCalls, toNativeMessages };
