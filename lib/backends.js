'use strict';

function isLoopback(hostname) {
  return ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(String(hostname).toLowerCase());
}

function validateBackend(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new Error('后端必须是对象');
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(b.name || '')) throw new Error('后端名必须为 1–64 位字母、数字、点、横线或下划线');
  if (!['ollama', 'openai'].includes(b.type)) throw new Error(`未知后端类型: ${b.type}`);
  if (b.timeoutMs != null && (!Number.isInteger(b.timeoutMs) || b.timeoutMs < 1 || b.timeoutMs > 600000)) throw new Error('后端超时必须为 1–600000 毫秒');
  if (b.models != null && (!Array.isArray(b.models) || b.models.some(m => typeof m !== 'string'))) throw new Error('模型列表必须为字符串数组');
  if (b.type === 'ollama') {
    if (!isLoopback(b.host || '127.0.0.1')) throw new Error('Ollama 后端仅允许本机');
    if (b.port != null && (!Number.isInteger(b.port) || b.port < 1 || b.port > 65535)) throw new Error('后端端口非法');
  } else {
    let u; try { u = new URL(b.url); } catch { throw new Error('OpenAI 后端地址非法'); }
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.hash || u.search) throw new Error('后端地址须为 HTTP(S)，不能包含用户名、密码、查询或片段');
    if (u.protocol === 'http:' && !isLoopback(u.hostname) && b.allowInsecureHttp !== true) throw new Error('远程 HTTP 会明文传输对话和后端密钥，请使用 HTTPS，或明确确认明文风险');
    if (b.path != null && (typeof b.path !== 'string' || !/^\/[\w./-]*$/.test(b.path) || b.path.startsWith('//'))) throw new Error('后端 path 非法');
    if (b.apiKey != null && (typeof b.apiKey !== 'string' || /[\r\n]/.test(b.apiKey))) throw new Error('后端密钥非法');
  }
  return b;
}

function validateBackends(backends) {
  if (!Array.isArray(backends) || backends.length > 32) throw new Error('后端须为数组，最多 32 个');
  const names = new Set();
  for (const b of backends) {
    validateBackend(b);
    if (names.has(b.name)) throw new Error('后端名重复');
    names.add(b.name);
  }
  return backends;
}

module.exports = { isLoopback, validateBackend, validateBackends };
