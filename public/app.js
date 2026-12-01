'use strict';
let ST = null;                 // /api/status 快照
let editingModelId = '', modelBusy = false;
let chosenModel = '';
let chosenEntrance = 'tailscale', editingSettings = false;
let pendingSetup = null, pendingJobId = '', advancingSetup = false, awaitingInstall = false;
const $ = id => document.getElementById(id);

async function api(p, opt = {}) {
  if (opt.method && opt.method !== 'GET') opt = { ...opt, headers: { 'content-type': 'application/json', ...opt.headers }, body: opt.body || '{}' };
  const r = await fetch(p, opt), body = await r.json();
  if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
  return body;
}
window.addEventListener('unhandledrejection', e => { e.preventDefault(); alert(e.reason?.message || '操作失败，请查看日志'); });

async function refresh() {
  try { ST = await api('/api/status'); render(); await advanceSetup(); }
  catch { $('heroStatus').textContent = '连接本机服务中…'; }
}

function render() {
  $('ver').textContent = ST.version || '';
  renderHero(); renderAlerts(); renderPrerequisites(); renderDetect(); renderEntrances(); renderModels();
  renderInstall(); renderImaCard(); renderHealth(); renderModelList();
  $('firstGuide').classList.toggle('hidden', !!ST.installed && !!ST.models?.length);
}

function renderHero() {
  const h = ST.health || {};
  const items = [];
  const tsOn = ST.installed && (ST.imaCard?.urls || []).some(u => u.includes('.ts.net'));
  const cfOn = ST.installed && (ST.imaCard?.urls || []).some(u => u.includes('trycloudflare'));
  items.push(pill('本机服务', 'on', '运行中'));
  if (tsOn) items.push(pill('Tailscale 入口', !h.tailscale ? 'warn' : h.tailscale.ok ? 'on' : 'off', !h.tailscale ? '检查中' : h.tailscale.ok ? '正常' : `异常 ${h.tailscale.reason || ''}`));
  if (cfOn) items.push(pill('Cloudflare 入口', !h.cloudflared ? 'warn' : h.cloudflared.ok ? 'on' : 'off', !h.cloudflared ? '检查中' : h.cloudflared.ok ? '正常' : `异常 ${h.cloudflared.reason || ''}`));
  if (ST.verify?.verifiedAt) items.push(pill('ima', 'on', '请求已到达'));
  $('heroStatus').innerHTML = items.join('');
}
const pill = (name, cls, txt) => `<span class="pill"><span class="dot ${cls}"></span>${esc(name)} · ${esc(txt)}</span>`;

// 页面每 2 秒重绘：关闭过的提示按 时间+类型 记住，避免关掉后立刻重新出现。
const dismissedAlerts = new Set();
const alertKey = a => `${a.at}|${a.type}`;
function dismissAlert(key) { dismissedAlerts.add(key); renderAlerts(); }
function renderAlerts() {
  const box = $('alertBox');
  const items = (ST.alerts || []).filter(a => !dismissedAlerts.has(alertKey(a))).slice(0, 2);
  if (!items.length) { box.innerHTML = ''; return; }
  const good = a => ['verify-ok', 'funnel-up'].includes(a.type);
  box.innerHTML = items.map(a => `<div class="banner ${good(a) ? 'ok' : 'warn'}">${good(a) ? '✅' : '⚠️'} ${esc(a.msg)}<button class="x" aria-label="关闭提示" data-alert="${esc(alertKey(a))}">×</button></div>`).join('');
}
$('alertBox').addEventListener('click', e => { const b = e.target.closest('[data-alert]'); if (b) dismissAlert(b.dataset.alert); });

function renderDetect() {
  const d = ST.detect; if (!d) return;
  const chips = [];
  const ts = d.tailscale || {};
  chips.push(chip('Tailscale', ts.installed ? (ts.logged ? `<span class="st-ok">已登录</span>` : `<span class="st-warn">未登录</span>`) : '<span class="st-bad">未安装</span>', ts.logged ? '可继续配置' : '使用上方按钮安装或登录'));
  chips.push(chip('cloudflared', d.cloudflared?.installed ? `<span class="st-ok">已安装</span>` : '<span class="st-bad">未安装</span>', d.cloudflared?.version || '可选入口'));
  const om = (d.ollama?.models || []).map(m => m.name).join('、');
  chips.push(chip('本机 Ollama', d.ollama?.running ? `<span class="st-ok">运行中</span>` : (d.ollama?.installed ? '<span class="st-warn">未运行</span>' : '<span class="st-bad">未安装</span>'), om || '—'));
  chips.push(chip('GPU', '', (d.hardware?.gpu || []).slice(0, 2).join(', ') || d.hardware?.summary || 'CPU 推理'));
  $('detectChips').innerHTML = chips.join('');
}
const chip = (name, st, val) => `<div class="chip"><div class="name"><span>${name}</span><span>${st}</span></div><div class="val">${esc(val)}</div></div>`;

function renderPrerequisites() {
  const d = ST.detect, setup = ST.prerequisites;
  if (!d || !setup) { $('prerequisiteCards').textContent = '正在检测本机工具…'; return; }
  const busy = setup.job?.active || !!pendingSetup;
  const cards = [
    ['tailscale', 'Tailscale', '推荐 · 日常对话', '提供稳定的访问地址，支持流式对话。安装可能需要 Windows 管理员授权；之后需登录自己的账号。'],
    ['cloudflared', 'cloudflared', '可选 · 非流式测试', '无需 Cloudflare 账号，安装到本应用目录。临时地址会变化，不支持流式对话；安装工具不会自动启用公网入口。']
  ];
  $('prerequisiteCards').innerHTML = cards.map(([id, name, label, description]) => {
    const tool = d[id] || {}, support = setup.tools[id];
    let action = '';
    if (!tool.installed && support.autoInstall) action = `<button class="btn btn-primary btn-mini" ${busy ? 'disabled' : ''} onclick="installDependency('${id}')">安装 ${name}</button>`;
    if (id === 'tailscale' && tool.installed && !tool.logged) action = `<button class="btn btn-primary btn-mini" ${busy ? 'disabled' : ''} onclick="loginTailscale()">登录 Tailscale</button>`;
    const status = tool.installed ? (id === 'tailscale' && !tool.logged ? '已安装 · 待登录' : '已就绪') : '尚未安装';
    return `<section class="dependency"><h3>${name} <span class="hint">${label}</span></h3><span class="${tool.installed ? 'st-ok' : 'st-warn'}">${status}</span><p>${description}</p><div class="row">${action}<a href="${esc(support.website)}" target="_blank" rel="noopener noreferrer">${!tool.installed && !support.autoInstall ? '前往官网安装' : '官方下载 / 安装说明'}</a></div></section>`;
  }).join('');
  const progress = $('prerequisiteProgress'), job = setup.job;
  progress.classList.toggle('hidden', !job);
  if (job) {
    progress.innerHTML = `<strong>${job.tool === 'tailscale' ? 'Tailscale' : 'cloudflared'}</strong> · ${esc(job.message)}${job.status === 'downloading' ? `<progress max="100" ${job.progress == null ? '' : `value="${job.progress}"`}></progress>` : ''}${job.url ? `<br><a class="btn btn-primary btn-mini" href="${esc(job.url)}" target="_blank" rel="noopener noreferrer">打开官方登录页面</a>` : ''}${pendingSetup ? '<p class="mt8">完成后将自动继续本次配置。</p>' : ''}`;
  }
}

async function installDependency(tool) {
  const name = tool === 'tailscale' ? 'Tailscale' : 'cloudflared';
  const note = tool === 'tailscale' ? 'Windows 可能要求管理员授权。安装后需要登录自己的 Tailscale 账号。' : '安装到本应用目录，无需账号；不会自动开启公网入口。';
  if (!confirm(`确认从官方来源下载并安装 ${name}？\n\n${note}`)) return;
  const setup = await api('/api/prerequisites/install', { method: 'POST', body: JSON.stringify({ tool, confirmed: true }) });
  ST.prerequisites = setup; render(); await refresh();
}
async function loginTailscale() {
  ST.prerequisites = await api('/api/ts-login', { method: 'POST' });
  render(); await refresh();
}

async function advanceSetup() {
  if (!pendingSetup || advancingSetup || ST.prerequisites?.job?.active) return;
  advancingSetup = true;
  try {
    const job = ST.prerequisites?.job;
    if (pendingJobId && job?.id === pendingJobId && ['error', 'needs_restart'].includes(job.status)) {
      pendingSetup = null; pendingJobId = ''; render(); return;
    }
    const missing = ['tailscale', 'cloudflared'].find(tool => pendingSetup.input.entrances[tool] && !ST.detect?.[tool]?.installed);
    if (missing) {
      if (!pendingSetup.approved.includes(missing)) throw new Error('环境发生变化，请重新点击开始配置并确认安装');
      ST.prerequisites = await api('/api/prerequisites/install', { method: 'POST', body: JSON.stringify({ tool: missing, confirmed: true }) });
      pendingJobId = ST.prerequisites.job.id; render(); return;
    }
    if (pendingSetup.input.entrances.tailscale && !ST.detect?.tailscale?.logged) {
      ST.prerequisites = await api('/api/ts-login', { method: 'POST' });
      pendingJobId = ST.prerequisites.job.id; render(); return;
    }
    await api('/api/install', { method: 'POST', body: JSON.stringify(pendingSetup.input) });
    awaitingInstall = true;
    pendingSetup = null; pendingJobId = '';
    $('installHint').textContent = '正在配置…页面会实时显示进度';
    ST = await api('/api/status'); render();
  } catch (e) {
    pendingSetup = null; pendingJobId = ''; render();
    $('installHint').textContent = e.message;
  } finally { advancingSetup = false; }
}

function renderEntrances() {
  const d = ST.detect; if (!d) return;
  const box = $('entranceOpts');
  if (box.dataset.built !== '1') {
    const tsChecked = ST.installed ? ST.entrances?.tailscale?.enabled : true;
    const cfChecked = !!ST.entrances?.cloudflared?.enabled;
    box.innerHTML = `
      <label class="opt ${tsChecked ? 'on' : ''}" id="optTs"><input type="checkbox" ${tsChecked ? 'checked' : ''} onchange="this.parentNode.classList.toggle('on',this.checked)">
        <div><div class="t">Tailscale Funnel <span class="tag">推荐 · 永久地址</span></div>
        <div class="d">地址永久不变，重启/断网自动恢复，需已登录 Tailscale</div></div></label>
      <label class="opt ${cfChecked ? 'on' : ''}" id="optCf">
        <input type="checkbox" ${cfChecked ? 'checked' : ''} onchange="this.parentNode.classList.toggle('on',this.checked)">
        <div><div class="t">Cloudflare 临时隧道 <span class="tag">仅非流式测试</span></div>
        <div class="d">内容和此入口密钥对 Cloudflare 可见；Quick Tunnel 不支持 SSE 流式对话。缺少工具时会先引导安装。</div></div></label>
      <label class="hint"><input type="checkbox" id="cfConsent" ${ST.entrances?.cloudflared?.privacyAccepted ? 'checked' : ''}> 我已了解 Cloudflare 内容可见和流式限制，仍选择启用。</label>`;
    box.dataset.built = '1';
  }
  for (const id of ['optTs', 'optCf']) $(id).querySelector('input').disabled = !!pendingSetup || !!ST.prerequisites?.job?.active;
}

function renderModels() {
  const models = (ST.models || []).filter(m => m.enabled);
  const current = models.find(m => m.isDefault) || models[0];
  setOptions($('modelSel'), models.map(m => [m.id, m.name + ' · ' + m.publicId]), current?.id);
  $('modelSel').disabled = !models.length;
  $('testCurrentBtn').disabled = !models.length || modelBusy;
  $('currentDetail').textContent = current ? `${current.url} · 内网模型：${current.model}` : '还没有模型，点击「添加模型」填写内网 URL 与模型 ID。';
  if (!models.some(m => m.publicId === chosenModel)) chosenModel = current?.publicId || '';
}

function renderInstall() {
  const done = ST.install && ST.install.done;
  if (done && awaitingInstall) { awaitingInstall = false; if (!ST.install.error) showTab('ima'); }
  if (ST.install?.done && !ST.install.error && pendingSetup === null && !editingSettings) $('setupCard').classList.add('hidden');
  else $('setupCard').classList.remove('hidden');
  if (ST.install?.error) $('installHint').textContent = '配置失败：' + ST.install.error;
  const st = $('steps');
  if (ST.install) {
    st.classList.remove('hidden');
    st.innerHTML = ST.install.steps.map(s =>
      `<div class="step ${s.status}"><span class="ic">${s.status === 'done' ? '✓' : s.status === 'error' ? '!' : ''}</span>${esc(s.name)}<span class="detail">${esc(s.detail || '')}</span></div>`).join('');
  }
  if (pendingSetup || ST.prerequisites?.job?.active) { $('installBtn').disabled = true; $('installBtn').textContent = '正在准备连接工具…'; }
  else if (ST.install && !done) { $('installBtn').disabled = true; $('installBtn').innerHTML = '<span class="spin"></span> 配置中…'; }
  else { $('installBtn').disabled = false; $('installBtn').textContent = ST.installed ? '保存配置' : '开始配置'; }
}

function renderImaCard() {
  const c = ST.imaCard;
  const show = ST.installed && c && c.urls.length && c.models.length;
  $('imaCardBox').classList.toggle('hidden', !show);
  $('imaEmpty').classList.toggle('hidden', !!show);
  if (!show) return;
  const endpoints = c.endpoints || [];
  if (!endpoints.some(e => e.which === chosenEntrance)) chosenEntrance = endpoints[0]?.which || 'tailscale';
  const endpoint = endpoints.find(e => e.which === chosenEntrance);
  const selector = $('entranceSelect');
  selector.innerHTML = endpoints.map(e => `<option value="${e.which}" ${e.which === chosenEntrance ? 'selected' : ''}>${e.which === 'tailscale' ? 'Tailscale（推荐）' : 'Cloudflare（仅非流式）'}</option>`).join('');
  $('vUrl').textContent = endpoint?.url || c.urls[0];
  $('vKey').textContent = endpoint?.apiKey || c.apiKey;
  if (!c.models.includes(chosenModel)) chosenModel = c.models[0];
  setOptions($('imaModelSel'), c.models.map(m => [m, m]), chosenModel);
  $('vModel').textContent = chosenModel;
  $('verifiedBanner').classList.toggle('hidden', !ST.verify?.verifiedAt);
  $('verifyBtn').disabled = !!(ST.verify?.verifiedAt || ST.verify?.armed);
  if (ST.verify?.verifiedAt) $('verifyMsg').textContent = '请求已到达，请在 ima 确认模型回复';
  else if (!ST.verify?.armed) { $('verifyBtn').textContent = '我已填好，开始验证'; $('verifyMsg').textContent = '填完后点这里，然后去 ima 随便问一句话'; }
}

function renderHealth() {
  const h = ST.health || {}; const chips = [];
  if (h.tailscale) chips.push(chip('Tailscale 入口', h.tailscale.ok ? '<span class="st-ok">本机自检通过</span>' : `<span class="st-bad">${esc(h.tailscale.reason)}</span>`, h.tailscale.url || ''));
  if (h.cloudflared) chips.push(chip('Cloudflare 非流式入口', h.cloudflared.ok ? '<span class="st-ok">列表探测可达</span>' : `<span class="st-bad">${esc(h.cloudflared.reason)}</span>`, h.cloudflared.url || ''));
  chips.push(chip('代理请求数', '', String(ST.stats?.proxyRequests ?? 0)));
  if (!h.tailscale && !h.cloudflared) chips.unshift(chip('公网入口', '', '尚未启用，请前往设置配置'));
  $('healthChips').innerHTML = chips.join('');
}

// ---------- 动作 ----------
async function redetect() { await api('/api/detect', { method: 'POST' }); refresh(); }
async function install() {
  if (!ST.detect) { alert('环境仍在检测，请稍后重试'); return; }
  const entrances = {
    tailscale: $('optTs').classList.contains('on') && $('optTs').querySelector('input').checked,
    cloudflared: $('optCf').querySelector('input').checked && $('optCf').querySelector('input').disabled === false
  };
  if (!entrances.tailscale && !entrances.cloudflared && !ST.installed) { alert('请先选择一种公网入口'); return; }
  if (entrances.cloudflared && !$('cfConsent').checked) { alert('请先确认 Cloudflare 内容可见和非流式限制'); return; }
  const preserveModels = !!ST.models?.length;
  const backends = !preserveModels && ST.detect?.ollama?.running ? [{ name: 'local-ollama', type: 'ollama', host: '127.0.0.1', port: 11434, numCtx: 16384, models: (ST.detect.ollama.models || []).map(m => m.name) }] : [];
  if (preserveModels ? !ST.models.some(m => m.enabled) : !backends[0]?.models.length) { alert('请先在模型服务中添加并启用一个模型'); showTab('models'); return; }
  const missing = ['tailscale', 'cloudflared'].filter(tool => entrances[tool] && !ST.detect[tool]?.installed);
  if (missing.some(tool => !ST.prerequisites?.tools[tool]?.autoInstall)) { alert('当前系统请先使用上方的官方下载链接安装所选工具，再点击重新检测'); return; }
  if (missing.length && !confirm(`本次需要安装：${missing.join('、')}。\n\n将从官方来源下载并校验，安装完成后自动继续配置。Tailscale 安装可能要求 Windows 管理员授权，并需要你完成账号登录。是否继续？`)) return;
  editingSettings = false;
  pendingSetup = { approved: missing, input: { entrances, backends, preserveModels, preserveBackends: !!ST.installed, cloudflareConsent: $('cfConsent').checked, defaultModel: chosenModel || backends[0]?.models[0] } };
  pendingJobId = ''; render(); await advanceSetup();
}
async function armVerify() {
  await api('/api/verify/arm', { method: 'POST' });
  $('verifyBtn').disabled = true; $('verifyBtn').innerHTML = '<span class="spin"></span> 等待 ima 请求…';
  $('verifyMsg').textContent = '现在去 ima 里随便问一句话（等首字可能 1–3 分钟）';
}
async function restartEntrance(w) { await api('/api/entrance/restart', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ which: w }) }); refresh(); }
async function rotateKey() { if (confirm('轮换所选入口的密钥后，需在 ima 中同步更新，确定？')) { await api('/api/key/rotate', { method: 'POST', body: JSON.stringify({ which: chosenEntrance }) }); refresh(); } }
async function cp(id, button) {
  await navigator.clipboard.writeText($(id).textContent);
  button.textContent = '已复制'; setTimeout(() => { button.textContent = '复制'; }, 1200);
}
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function showTab(name) {
  document.querySelectorAll('.tab').forEach(el => el.classList.toggle('hidden', el.id !== 'tab-' + name));
  document.querySelectorAll('nav button').forEach(el => { el.classList.toggle('active', el.dataset.tab === name); el.setAttribute('aria-current', el.dataset.tab === name ? 'page' : 'false'); });
  if (name === 'settings') { editingSettings = true; renderInstall(); }
}
function setOptions(select, options, value) {
  const html = options.length ? options.map(([id, name]) => `<option value="${esc(id)}">${esc(name)}</option>`).join('') : '<option value="">尚未添加模型</option>';
  if (select.innerHTML !== html) select.innerHTML = html;
  select.value = value || '';
}
function renderModelList() {
  const html = (ST.models || []).map(m => `<article class="card model-card" data-model-id="${esc(m.id)}"><div class="model-title"><h3>${esc(m.name)}</h3>${m.isDefault ? '<span class="tag">默认</span>' : ''}<span class="hint">${m.enabled ? '已启用' : '已停用'}</span></div><code>${esc(m.url)}</code><div class="model-meta"><span>内网模型 ID</span><span>${esc(m.model)}</span><span>ima 模型 ID</span><span>${esc(m.publicId)}</span></div><div class="row"><button class="btn btn-mini" data-action="test">测试</button><button class="btn btn-mini" data-action="edit">编辑</button><button class="btn btn-mini" data-action="default" ${m.isDefault || !m.enabled ? 'disabled' : ''}>设为默认</button><button class="btn btn-mini" data-action="copy" ${!m.enabled ? 'disabled' : ''}>ima 配置</button><button class="btn btn-mini" data-action="toggle">${m.enabled ? '停用' : '启用'}</button><button class="btn btn-mini" data-action="delete">删除</button></div></article>`).join('') || '<div class="card hint">还没有模型。点击「添加模型」，填写内网 URL 和模型 ID 即可；不要求模型服务提供模型列表。</div>';
  if ($('modelList').innerHTML !== html) $('modelList').innerHTML = html;
}
$('modelList').addEventListener('click', async e => {
  const button = e.target.closest('[data-action]'); if (!button) return;
  const id = button.closest('[data-model-id]').dataset.modelId;
  const model = ST.models.find(m => m.id === id); if (!model) return;
  const action = button.dataset.action;
  if (action === 'edit') return openModel(id);
  if (action === 'copy') { chosenModel = model.publicId; renderImaCard(); showTab('ima'); return; }
  if (action === 'test') return testSaved(id, 'modelActionMsg');
  if (action === 'delete' && !confirm(`删除「${model.name}」？ima 中使用此模型 ID 的配置将不再可用。${model.isDefault ? '默认模型将切换到下一个已启用模型。' : ''}`)) return;
  if (action === 'toggle' && model.enabled && !confirm(`停用「${model.name}」后，ima 将无法调用此 ID。${model.isDefault ? '默认模型将切换到下一个已启用模型。' : ''}继续？`)) return;
  await api('/api/models/' + action, { method: 'POST', body: JSON.stringify({ id, enabled: !model.enabled }) }); await refresh();
});
async function selectDefault(id) { if (id) { await api('/api/models/default', { method: 'POST', body: JSON.stringify({ id }) }); $('overviewTest').textContent = ''; await refresh(); } }
function openModel(id) {
  showTab('models'); $('modelForm').reset(); editingModelId = id || '';
  const m = ST.models?.find(m => m.id === id);
  $('modelTitle').textContent = m ? '编辑模型' : '添加模型';
  $('rName').value = m?.name || ''; $('rType').value = m?.type || 'openai'; $('rUrl').value = m?.url || '';
  $('rModel').value = m?.model || ''; $('rPublicId').value = m?.publicId || ''; $('rInsecure').checked = !!m?.allowInsecureHttp; $('rEnabled').checked = m?.enabled !== false;
  $('rKey').placeholder = m?.hasApiKey ? '已保存；留空保留原 Key' : '没有可留空';
  $('clearKeyLabel').classList.toggle('hidden', !m?.hasApiKey); $('rMsg').textContent = '';
  modelTypeChanged(); $('modelDialog').showModal();
}
function closeModel() { if (!modelBusy) $('modelDialog').close(); }
$('modelDialog').addEventListener('cancel', e => { if (modelBusy) e.preventDefault(); });
function modelTypeChanged() {
  const local = $('rType').value === 'ollama'; $('urlFields').classList.toggle('hidden', local); $('keyFields').classList.toggle('hidden', local); $('rUrl').required = !local;
  $('localModels').innerHTML = local ? (ST.detect?.ollama?.models || []).map(m => `<option value="${esc(m.name)}"></option>`).join('') : '';
  if (local && !$('rModel').value && ST.detect?.ollama?.models?.length === 1) $('rModel').value = ST.detect.ollama.models[0].name;
  previewUrl();
}
function previewUrl() {
  try {
    const u = new URL($('rUrl').value.trim()); u.pathname = u.pathname.replace(/\/+$/, '');
    if (!u.pathname || u.pathname === '/') u.pathname = '/v1/chat/completions'; else if (/\/v1$/.test(u.pathname)) u.pathname += '/chat/completions';
    $('urlPreview').textContent = '实际请求：' + u.href;
    const saved = editingModelId && ST.models?.find(m => m.id === editingModelId);
    if (saved?.hasApiKey && saved.type === 'openai') {
      let moved = true; try { moved = new URL(saved.url).origin !== u.origin; } catch {}
      $('rKey').placeholder = moved ? '地址已更换，请重新填写上游 Key（或勾选清除）' : '已保存；留空保留原 Key';
    }
  } catch { $('urlPreview').textContent = '可填完整聊天 URL；仅填主机地址或 /v1 时，会补全标准聊天路径。'; }
}
function modelInput() { return { id: editingModelId || undefined, name: $('rName').value.trim(), type: $('rType').value, url: $('rUrl').value.trim(), model: $('rModel').value.trim(), publicId: $('rPublicId').value.trim(), apiKey: $('rKey').value, clearApiKey: $('rClearKey').checked, allowInsecureHttp: $('rInsecure').checked, enabled: $('rEnabled').checked }; }
function modelWorking(busy) { modelBusy = busy; $('modelForm').querySelectorAll('input,select,button').forEach(el => { el.disabled = busy; }); $('testCurrentBtn').disabled = busy || !ST.models?.some(m => m.enabled); }
async function saveModel() {
  if (modelBusy) return;
  const input = modelInput(); modelWorking(true);
  try { await api('/api/models/save', { method: 'POST', body: JSON.stringify(input) }); await refresh(); $('modelDialog').close(); $('modelActionMsg').textContent = '模型已保存。可点击测试，或查看此模型的 ima 配置。'; }
  catch (e) { $('rMsg').textContent = e.message; }
  finally { modelWorking(false); }
}
async function testDraft() {
  if (modelBusy || !$('modelForm').reportValidity()) return;
  await runModelTest(modelInput(), 'rMsg');
}
async function testSaved(id, output) { if (!modelBusy) await runModelTest({ id, saved: true }, output); }
async function testCurrent() { const m = ST.models?.find(m => m.isDefault); if (m) await testSaved(m.id, 'overviewTest'); }
async function runModelTest(input, output) {
  modelWorking(true); $(output).textContent = '正在由本机请求内网模型，最长等待 20 秒…';
  try { const result = await api('/api/models/test', { method: 'POST', body: JSON.stringify(input) }); $(output).textContent = (result.ok ? '✓ ' : '未通过：') + result.message + `（${(result.elapsedMs / 1000).toFixed(1)} 秒）`; }
  catch (e) { $(output).textContent = e.message; } finally { modelWorking(false); }
}

// 日志折叠面板展开时加载
document.querySelector('details.adv').addEventListener('toggle', async e => {
  if (e.target.open) { const r = await api('/api/logs'); $('logs').textContent = (r.lines || []).join('\n'); }
});

refresh();
setInterval(refresh, 2000);
