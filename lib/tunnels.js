// 隧道管理：Tailscale Funnel（永久域名）+ cloudflared 快隧道（URL 捕获/变更检测）
'use strict';
const defaultDetect = require('./detect');
function createTunnelManager(services = {}) {
  const spawn = services.spawn || require('child_process').spawn;
  const run = services.run || defaultDetect.run;
  const findTailscale = services.findTailscale || defaultDetect.findTailscale;
  const findCloudflared = services.findCloudflared || defaultDetect.findCloudflared;

  // ============ Tailscale Funnel ============
  const ts = () => findTailscale();

  async function funnelSet(localPort, publicPort = 8443) {
    const exe = await ts(); if (!exe) throw new Error('未安装 Tailscale');
    const r = await run(exe, ['funnel', '--bg', `--https=${publicPort}`, String(localPort)], 20000);
    if (!r.ok) throw new Error(`funnel 配置失败: ${r.out.slice(0, 300) || r.err}`);
    return funnelUrl(publicPort);
  }
  async function funnelOff(localPort, publicPort = 8443) {
    const exe = await ts(); if (!exe) throw new Error('无法关闭 Funnel：未找到 Tailscale');
    // 仅撤销本项目所在端口，不使用 reset 破坏其他服务。
    const before = await run(exe, ['funnel', 'status', '--json'], 10000);
    if (!before.ok) throw new Error('无法读取 Funnel 状态，未改变入口');
    const status = parseJson(before, '无法解析 Funnel 状态，未改变入口');
    const hostOnPort = host => host.endsWith(`:${publicPort}`);
    const served = Object.keys(status.Web || {}).some(hostOnPort);
    const exposed = Object.entries(status.AllowFunnel || {}).some(([host, on]) => on && hostOnPort(host));
    // 映射已被手动撤销或 Tailscale 已重置：目标状态已经达成，不再调用 off（它会因处理器不存在而报错）。
    if (!served && !exposed && !status.TCP?.[publicPort]) return;
    for (const [host, web] of Object.entries(status.Web || {})) {
      if (!host.endsWith(`:${publicPort}`)) continue;
      const handlers = Object.values(web.Handlers || {});
      if (Object.keys(web.Handlers || {}).some(mount => mount !== '/') || handlers.some(h => h.Proxy !== `http://127.0.0.1:${localPort}` && h.Proxy !== `http://localhost:${localPort}`)) throw new Error('该 Funnel 端口包含其他服务，拒绝自动关闭');
    }
    if (status.TCP?.[publicPort] && !Object.keys(status.Web || {}).some(host => host.endsWith(`:${publicPort}`))) throw new Error('该 Funnel 端口包含其他服务，拒绝自动关闭');
    const r = await run(exe, ['funnel', `--https=${publicPort}`, String(localPort), 'off'], 20000);
    if (!r.ok) throw new Error('Funnel 关闭失败，入口状态未标为关闭');
    const after = await run(exe, ['funnel', 'status', '--json'], 10000);
    if (!after.ok || Object.entries(parseJson(after, 'Funnel 关闭后无法确认状态，请检查 Tailscale').AllowFunnel || {}).some(([host, on]) => on && hostOnPort(host))) throw new Error('Funnel 关闭后仍存在公网映射，请检查 Tailscale');
  }
  // 只解析 stdout：tailscale 会把版本不一致等警告写到 stderr。
  function parseJson(result, message) {
    try { return JSON.parse(result.stdout ?? result.out); } catch { throw new Error(message); }
  }
  async function funnelUrl(publicPort = 8443) {
    const exe = await ts(); if (!exe) return '';
    const st = await run(exe, ['status', '--json'], 10000);
    try {
      const dns = JSON.parse(st.stdout ?? st.out).Self.DNSName.replace(/\.$/, '');
      return dns ? `https://${dns}${publicPort === 443 ? '' : ':' + publicPort}` : '';
    } catch { return ''; }
  }
  async function funnelHealthCheck(url, apiKey, timeoutMs = 12000) {
    if (!url) return { ok: false, reason: 'no-url' };
    try {
      const res = await fetch(`${url}/v1/models`, { headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(timeoutMs) });
      return { ok: res.status === 200, reason: `http-${res.status}` };
    } catch (e) { return { ok: false, reason: e.name === 'TimeoutError' ? 'timeout' : e.message }; }
  }

  // ============ cloudflared 快隧道 ============
  class CloudflaredQuick {
    constructor() { this.proc = null; this.url = ''; this.log = []; this.exe = null; }
    async start(localPort) {
      this.exe = this.exe || await findCloudflared();
      if (!this.exe) throw new Error('未找到 cloudflared');
      await this.stop();
      return new Promise((resolve, reject) => {
        const args = ['tunnel', '--url', `http://127.0.0.1:${localPort}`, '--no-autoupdate', '--protocol', 'http2'];
        const proc = this.proc = spawn(this.exe, args, { windowsHide: true });
        let settled = false;
        const fail = message => { if (!settled) { settled = true; clearTimeout(timer); proc.kill(); reject(new Error(message)); } };
        const timer = setTimeout(() => fail('30 秒内未捕获到隧道 URL'), 30000);
        const feed = d => {
          if (this.proc !== proc) return;
          const got = this._feed(d);
          if (got && !settled) { settled = true; clearTimeout(timer); resolve(got); }
        };
        proc.stdout.on('data', feed); proc.stderr.on('data', feed);
        proc.on('error', () => fail('cloudflared 启动失败'));
        proc.on('exit', code => { fail(`cloudflared 已退出 (${code})`); if (this.proc === proc) { this.proc = null; this.url = ''; } });
      });
    }
    _feed(buf) {
      const text = buf.toString('utf8');
      for (const line of text.split('\n').slice(-8)) this.log.push(line.trim());
      if (this.log.length > 200) this.log = this.log.slice(-100);
      const m = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com(?=[\s/]|$)/);
      if (m && m[0] !== this.url) { this.url = m[0]; return this.url; }
      if (m) return this.url;
      return null;
    }
    async stop() {
      const proc = this.proc;
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => { proc.removeListener('exit', done); reject(new Error('cloudflared 未退出，不能确认入口关闭')); }, 5000);
          function done() { clearTimeout(timer); resolve(); }
          proc.once('exit', done);
          try { if (!proc.kill()) { clearTimeout(timer); proc.removeListener('exit', done); reject(new Error('无法停止 cloudflared')); } } catch (e) { clearTimeout(timer); reject(e); }
        });
      }
      if (this.proc === proc) this.proc = null;
      this.url = '';
    }
    alive() { return !!this.proc; }
  }

  // 检测系统已有 Node（供安装脚本判断）
  async function nodeVersion() {
    const r = await run(process.execPath, ['--version']);
    return r.ok ? r.out.trim() : '';
  }

  return { funnelSet, funnelOff, funnelUrl, funnelHealthCheck, CloudflaredQuick, nodeVersion };
}
module.exports = { ...createTunnelManager(), createTunnelManager };
