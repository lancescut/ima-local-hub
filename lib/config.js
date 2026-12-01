// 配置管理：跨平台路径、默认值、原子写入
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';

function dataDir() {
  // 测试与隔离运行使用的显式数据目录。不依赖 ProgramData 的大小写覆盖：
  // Windows 下 Node 对环境变量按不区分大小写去重，PROGRAMDATA 与 ProgramData 并存时覆盖可能失效。
  const override = process.env.IMA_HUB_DATA_DIR;
  if (override) {
    if (!path.isAbsolute(override)) throw new Error('IMA_HUB_DATA_DIR 必须是绝对路径');
    return override;
  }
  if (process.env.HUB_ENV === 'dev') return path.join(__dirname, '..', 'devdata');
  if (IS_WIN) {
    const pd = process.env.ProgramData || 'C:\\ProgramData';
    return path.join(pd, 'ImaLocalHub');
  }
  if (IS_MAC) return path.join(os.homedir(), 'Library', 'Application Support', 'ImaLocalHub');
  return path.join(os.homedir(), '.config', 'ima-local-hub');
}

function genKey() { return 'sk-hub-' + crypto.randomBytes(16).toString('hex'); }

function defaultConfig() {
  return {
    version: 1,
    installedAt: null,
    apiKey: genKey(),
    ports: { ui: 18080, proxy: 18081, cloudflareProxy: 18082 },
    entrances: {
      // tailscale: { enabled, url }  cloudflared: { enabled, mode:'quick'|'named', url, tunnelName? }
      tailscale: { enabled: false, url: '' },
      cloudflared: { enabled: false, mode: 'quick', url: '', apiKey: genKey(), privacyAccepted: false }
    },
    backends: [
      // { name:'local-ollama', type:'ollama', host:'127.0.0.1', port:11434, numCtx:16384, think:false }
      // { name:'remote', type:'openai', url:'http://192.168.1.10:8000', apiKey:'...', model:'x' }
    ],
    defaultBackend: 'local-ollama',
    modelRoutes: {}, // ima模型名 -> backend name（未命中走 defaultBackend）
    verify: { armed: false, armedAt: null, verifiedAt: null }
    // 日志由启动器按大小滚动（5MB，保留 1 份），不再使用未实现的 logs.keepDays。
  };
}

// ProgramData 允许任何本机用户创建子目录：若他人抢先创建本目录，所有者仍可改 ACL 读取密钥。
// 仅允许当前用户、Administrators、SYSTEM 拥有数据目录（按 SID 比较，不受系统语言影响）。
const TRUSTED_OWNERS = ['S-1-5-32-544', 'S-1-5-18'];
function ownerAllowed(ownerSid, currentSid) {
  return !!ownerSid && (ownerSid === currentSid || TRUSTED_OWNERS.includes(ownerSid));
}
function readOwner(dir) {
  const script = "$a=Get-Acl -LiteralPath $env:IMA_OWNER_DIR; $a.GetOwner([Security.Principal.SecurityIdentifier]).Value; [Security.Principal.WindowsIdentity]::GetCurrent().User.Value";
  const out = require('child_process').execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { env: { ...process.env, IMA_OWNER_DIR: dir }, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  const [owner, current] = out.trim().split(/\r?\n/).map(s => s.trim());
  return { owner, current };
}
const checkedDirs = new Set();
function assertDataDirOwner(dir, reader = readOwner) {
  if (!IS_WIN || process.env.HUB_ENV === 'dev' || checkedDirs.has(dir) || !fs.existsSync(dir)) return;
  let result;
  try { result = reader(dir); } catch { throw new Error(`无法确认数据目录的所有者，已停止以保护密钥: ${dir}`); }
  if (!ownerAllowed(result.owner, result.current)) {
    throw new Error(`数据目录的所有者（${result.owner}）不是当前用户或管理员，可能被其他账户抢先创建；为防止密钥泄露已停止。请删除该目录或由管理员修正所有者: ${dir}`);
  }
  checkedDirs.add(dir);
}

function load() {
  const dir = dataDir();
  assertDataDirOwner(dir);
  const file = path.join(dir, 'config.json');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return defaultConfig(); throw new Error(`无法读取配置，请检查权限: ${file}`); }
  try { return normalizeConfig(JSON.parse(text)); }
  catch { throw new Error(`配置损坏，服务已停止以保留原密钥。请修复或恢复备份: ${file}`); }
}

function normalizeConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.apiKey !== 'string' || !raw.apiKey || !Array.isArray(raw.backends)) throw new Error('invalid config');
  const base = defaultConfig();
  const cfg = { ...base, ...raw, ports: { ...base.ports, ...raw.ports }, verify: { ...base.verify, ...raw.verify }, entrances: {
    tailscale: { ...base.entrances.tailscale, ...raw.entrances?.tailscale },
    cloudflared: { ...base.entrances.cloudflared, ...raw.entrances?.cloudflared }
  } };
  const ports = Object.values(cfg.ports);
  if (ports.some(p => !Number.isInteger(p) || p < 1 || p > 65535) || new Set(ports).size !== ports.length) throw new Error('invalid ports');
  if (!cfg.entrances.cloudflared.apiKey || cfg.entrances.cloudflared.apiKey === cfg.apiKey) cfg.entrances.cloudflared.apiKey = genKey();
  // 旧 CF 曾与 Funnel 共用密钥；迁移时撤销这把已通过 CF 的凭证。
  if (!raw.ports?.cloudflareProxy && (raw.entrances?.cloudflared?.enabled || raw.entrances?.cloudflared?.url)) {
    cfg.apiKey = genKey();
    cfg.verify.verifiedAt = null;
    cfg.migrationNotice = '旧版 Cloudflare 曾使用共享密钥。升级已轮换 Tailscale Key，请在 ima 中更新；CF 需重新确认风险后使用独立 Key。';
  }
  return cfg;
}

const aclApplied = new Set();
// Windows 上杀毒或索引服务可能短暂占用目标文件，rename 会报 EPERM/EBUSY/EACCES；短暂重试后再报错。
function renameWithRetry(from, to, rename = fs.renameSync, attempts = 6) {
  for (let i = 1; ; i++) {
    try { return rename(from, to); }
    catch (e) {
      if (i >= attempts || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * i);
    }
  }
}

function save(cfg) {
  const dir = dataDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertDataDirOwner(dir);
  // 在写入密钥前收紧权限；失败必须可见，不能静默声称 ACL 已设置。
  // ACL 每个进程每个目录设置一次即可：同步子进程会阻塞事件循环，不应在每次保存时运行。
  if (IS_WIN && process.env.HUB_ENV !== 'dev' && !aclApplied.has(dir)) {
    const u = [process.env.USERDOMAIN, process.env.USERNAME].filter(Boolean).join('\\');
    require('child_process').execFileSync('icacls', [dir, '/inheritance:r', '/grant:r', `${u}:(OI)(CI)F`, '/grant:r', '*S-1-5-32-544:(OI)(CI)F', '/grant:r', '*S-1-5-18:(OI)(CI)F', '/remove:g', '*S-1-1-0', '*S-1-5-11', '*S-1-5-32-545'], { stdio: 'ignore', windowsHide: true });
    aclApplied.add(dir);
  }
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'config.json');
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { encoding: 'utf8', mode: 0o600 });
  renameWithRetry(tmp, file);
  if (!IS_WIN) fs.chmodSync(file, 0o600);
  return cfg;
}

module.exports = { load, save, defaultConfig, normalizeConfig, dataDir, genKey, ownerAllowed, assertDataDirOwner, renameWithRetry, IS_WIN, IS_MAC };
