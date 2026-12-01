'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const packages = require('./prerequisite-packages.json');
const defaultDetect = require('./detect');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const psQuote = text => "'" + String(text).replace(/'/g, "''") + "'";
const failure = (message, status = 400) => Object.assign(new Error(message), { status });

function trustedDownload(url) {
  const u = new URL(url);
  return u.protocol === 'https:' && !u.username && !u.password && !u.port &&
    ['pkgs.tailscale.com', 'dl.tailscale.com', 'github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(u.hostname);
}

async function downloadVerified(pkg, file, progress, signal, fetcher = fetch) {
  let url = pkg.url, response;
  if (!/^[a-f0-9]{64}$/.test(pkg.sha256)) throw new Error('安装包校验信息无效');
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (!trustedDownload(url)) throw new Error('下载地址不是受信任的官方来源');
    response = await fetcher(url, { redirect: 'manual', signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const next = response.headers.get('location');
      await response.body?.cancel();
      if (!next) throw new Error('下载重定向无效');
      url = new URL(next, url).href; response = null;
    } else break;
  }
  if (!response?.ok || !response.body) throw new Error(`官方下载失败（${response?.status || '重定向过多'}），请检查网络后重试`);
  const total = Number(response.headers.get('content-length')) || 0;
  const limit = 200 * 1024 * 1024;
  if (total > limit) { await response.body.cancel(); throw new Error('下载文件超过大小限制'); }
  const handle = await fs.promises.open(file, 'wx');
  const hash = crypto.createHash('sha256'); let received = 0;
  try {
    for await (const chunk of response.body) {
      received += chunk.length;
      if (received > limit) throw new Error('下载文件超过大小限制');
      hash.update(chunk); await handle.writeFile(chunk);
      progress(total ? Math.min(99, Math.floor(received / total * 100)) : null);
    }
  } finally { await handle.close(); }
  if (!received || (total && received !== total) || hash.digest('hex') !== pkg.sha256) {
    throw new Error('安装包校验失败，未运行下载文件；请重试或前往官网下载');
  }
}

function powershell(script, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { windowsHide: true, maxBuffer: 1024 * 1024, timeout: timeoutMs }, (error, stdout) => {
        if (error) reject(new Error(error.killed ? '系统安装操作超时，请重试或使用官方安装程序' : '系统安装操作未完成，请重试或使用官方安装程序'));
        else resolve(stdout.trim());
      });
  });
}

async function installTailscale(file, runPs = powershell) {
  const signature = JSON.parse(await runPs(`$s=Get-AuthenticodeSignature -LiteralPath ${psQuote(file)}; @{status=$s.Status.ToString();subject=$s.SignerCertificate.Subject} | ConvertTo-Json -Compress`, 30000));
  if (signature.status !== 'Valid' || !/\bTailscale\b/.test(signature.subject || '')) throw new Error('Tailscale 安装包签名验证失败，已停止安装');
  // The MSI path is generated locally, never supplied by the browser. RunAs preserves the Windows UAC prompt.
  const args = '/i "' + file + '" /qn /norestart TS_NOLAUNCH=1';
  const result = await runPs(`$ErrorActionPreference='Stop'; try { $p=Start-Process -FilePath (Join-Path $env:SystemRoot 'System32/msiexec.exe') -ArgumentList ${psQuote(args)} -Verb RunAs -WindowStyle Hidden -Wait -PassThru; Write-Output $p.ExitCode } catch { if ($_.Exception.NativeErrorCode -eq 1223) { Write-Output 1223 } else { Write-Output 1603 } }`, 10 * 60 * 1000);
  // ExitCode 为 $null 时 PowerShell 无输出；空/非数字结果绝不能按 0（成功）处理。
  if (!/^\d+$/.test(result)) throw new Error('无法确认 Tailscale 安装结果，请重试或前往官网手动安装');
  const code = Number(result);
  if (code === 1223 || code === 1602) throw new Error('已取消系统授权或安装；可再次点击安装重试');
  if (code === 1618) throw new Error('Windows 正在安装其他程序，请完成后重试');
  if (![0, 3010, 1641].includes(code)) throw new Error(`Tailscale 安装失败（${code}），请检查管理员权限或前往官网手动安装`);
  return { rebootRequired: code !== 0 };
}

function createPrerequisites(services = {}) {
  const detect = services.detect || defaultDetect;
  const platform = services.platform || process.platform;
  const arch = services.arch || (process.env.PROCESSOR_ARCHITEW6432 === 'ARM64' || process.env.PROCESSOR_ARCHITECTURE === 'ARM64' ? 'arm64' : process.arch);
  const root = services.appRoot || path.join(__dirname, '..');
  let job = null, work = Promise.resolve(), controller = null, loginProcess = null;
  const available = tool => platform === 'win32' && !!packages[tool]?.[arch];
  const snapshot = () => ({ tools: Object.fromEntries(Object.entries(packages).map(([id, p]) => [id, { autoInstall: available(id), website: p.website, version: p.version }])), job: job ? { ...job } : null });
  const update = fields => { job = { ...job, ...fields }; };
  async function installed(tool) {
    return tool === 'tailscale' ? await detect.findTailscale() : await detect.findCloudflared();
  }
  async function refresh() { if (services.onRefresh) await services.onRefresh(); }
  function launch(kind, tool, action) {
    if (job?.active) throw failure('已有安装或登录正在进行，请等待完成', 409);
    job = { id: crypto.randomUUID(), kind, tool, active: true, status: 'checking', progress: null, message: '正在检查…', url: '' };
    work = Promise.resolve().then(action).catch(e => update({ status: 'error', message: e.name === 'TimeoutError' || e.name === 'AbortError' ? '操作超时或已中止，请检查网络后重试' : e.message, url: '' }))
      .finally(async () => {
        try { await refresh(); } catch { if (job.status === 'done') update({ status: 'error', message: '安装已结束，但重新检测失败，请点击重新检测后继续' }); }
        update({ active: false }); controller = null;
      });
    return snapshot();
  }
  function startInstall(input) {
    if (!input || !Object.hasOwn(packages, input.tool) || input.confirmed !== true) throw failure('请先确认要安装的工具');
    const tool = input.tool;
    if (!available(tool)) throw failure('此系统暂不支持自动安装，请使用页面中的官方下载链接');
    return launch('install', tool, async () => {
      if (await installed(tool)) { update({ status: 'done', message: '已检测到安装，直接使用现有版本' }); return; }
      const dir = await fs.promises.mkdtemp(path.join(services.tmpRoot || os.tmpdir(), 'ima-setup-'));
      const file = path.join(dir, tool === 'tailscale' ? 'tailscale.msi' : 'cloudflared.exe');
      try {
        controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5 * 60 * 1000)]);
        update({ status: 'downloading', message: '正在从官方来源下载…', progress: 0 });
        await (services.download || downloadVerified)(packages[tool][arch], file, value => update({ progress: value }), signal);
        update({ status: 'installing', progress: 100, message: tool === 'tailscale' ? '正在安装；如出现 Windows 授权窗口，请选择“是”' : '正在安装 cloudflared…' });
        let rebootRequired = false;
        if (tool === 'tailscale') {
          ({ rebootRequired = false } = await (services.installTailscale || installTailscale)(file, services.powershell || powershell));
        } else {
          // Portable installation is local to this app and never starts a public tunnel.
          const bin = path.join(root, 'bin'); await fs.promises.mkdir(bin, { recursive: true });
          await fs.promises.copyFile(file, path.join(bin, 'cloudflared.exe'), fs.constants.COPYFILE_EXCL);
        }
        if (rebootRequired) { update({ status: 'needs_restart', message: '安装已完成，Windows 要求重启；重启后返回本页继续', rebootRequired: true }); return; }
        let found;
        for (let i = 0; i < (services.verifyAttempts || 10); i++) { found = await installed(tool); if (found) break; await sleep(services.verifyDelay ?? 1000); }
        if (!found) throw new Error('安装已结束，但尚未检测到工具。请重新检测，或重启后重试');
        update({ status: 'done', message: tool === 'tailscale' ? 'Tailscale 已安装，下一步登录账号' : 'cloudflared 已安装，无需注册账号' });
      } finally {
        // Delete only the files created by this job, never a recursive computed directory.
        await fs.promises.unlink(file).catch(() => {});
        await fs.promises.rmdir(dir).catch(() => {});
      }
    });
  }
  function startLogin() {
    return launch('login', 'tailscale', async () => {
      const current = await detect.detectTailscale();
      if (current.logged) { update({ status: 'done', message: 'Tailscale 已登录' }); return; }
      const exe = await detect.findTailscale();
      if (!exe) throw new Error('请先安装 Tailscale');
      update({ status: 'waiting_login', message: '正在获取官方登录链接…' });
      await new Promise((resolve, reject) => {
        const child = loginProcess = (services.spawn || spawn)(exe, ['login', '--timeout=5m'], { windowsHide: true });
        let tail = '', settled = false;
        const finish = error => { if (settled) return; settled = true; clearTimeout(timer); loginProcess = null; error ? reject(error) : resolve(); };
        const timer = setTimeout(() => { child.kill(); finish(new Error('登录超时，请重新点击登录；也可从系统托盘打开 Tailscale')); }, 310000);
        const feed = bytes => {
          tail = (tail + bytes.toString('utf8')).slice(-8192);
          const url = tail.match(/https:\/\/login\.tailscale\.com\/[a-zA-Z0-9/_?=.-]+/)?.[0];
          if (url) update({ url, message: '请打开官方登录页面完成注册或登录，完成后会自动检测' });
        };
        child.stdout.on('data', feed); child.stderr.on('data', feed);
        child.on('error', () => finish(new Error('无法启动 Tailscale 登录，请从系统托盘打开 Tailscale')));
        child.on('close', code => finish(code === 0 ? null : new Error('登录未完成，请重试或从系统托盘打开 Tailscale')));
      });
      const after = await detect.detectTailscale();
      if (!after.logged) throw new Error('尚未确认登录成功，请检查 Tailscale 账号或设备审批状态后重新检测');
      update({ status: 'done', message: 'Tailscale 已登录，可以继续配置', url: '' });
    });
  }
  async function close() { controller?.abort(); loginProcess?.kill(); await work; }
  return { snapshot, startInstall, startLogin, busy: () => !!job?.active, wait: () => work, close };
}
module.exports = { createPrerequisites, downloadVerified, trustedDownload, installTailscale };
