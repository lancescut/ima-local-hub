'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync, spawn } = require('child_process');
if (process.platform !== 'win32') { console.log('Windows upgrade tests skipped on this OS'); process.exit(0); }
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'ima-upgrade-test-'));
const app = path.join(fixture, 'custom-install');
const local = path.join(fixture, 'local');
const canonical = path.join(local, 'Programs', 'ImaLocalHub');
const data = path.join(fixture, 'data', 'ImaLocalHub');
const { isolatedEnv, assertTempPath } = require('./isolated-env');
// 升级脚本会删除 LOCALAPPDATA 下的旧程序副本和 ProgramData 下的数据，两者都必须指向临时夹具。
const env = isolatedEnv({ LOCALAPPDATA: assertTempPath(local), ProgramData: assertTempPath(path.dirname(data)) });
const installer = path.join(__dirname, '..', 'installer');
const quote = s => "'" + s.replace(/'/g, "''") + "'";
function ps(code) { return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from("$ErrorActionPreference='Stop'; " + code, 'utf16le').toString('base64')], { env, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
function write(file, content) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); }
function finish(reset = false) { ps(`& ${quote(path.join(installer, 'upgrade.ps1'))} -Mode Finish -AppDir ${quote(app)} ${reset ? '-ResetData' : ''}; exit $LASTEXITCODE`); }
let child;
(async () => {
  // 在执行任何升级脚本之前，确认 PowerShell 实际看到的是夹具路径；否则立即中止。
  const seen = JSON.parse(ps('@{ local = $env:LOCALAPPDATA; data = $env:ProgramData } | ConvertTo-Json -Compress'));
  if (path.resolve(seen.local).toLowerCase() !== path.resolve(local).toLowerCase() || path.resolve(seen.data).toLowerCase() !== path.resolve(path.dirname(data)).toLowerCase()) {
    throw new Error(`环境隔离失败，已中止且未执行升级脚本: LOCALAPPDATA=${seen.local} ProgramData=${seen.data}`);
  }
  write(path.join(app, 'package.json'), '{"name":"ima-local-hub","version":"1.0.4"}');
  write(path.join(app, 'hub.js'), 'setInterval(()=>{},1000); console.log("ready");');
  write(path.join(canonical, 'package.json'), '{"name":"ima-local-hub","version":"1.0.0"}');
  write(path.join(canonical, 'hub.js'), 'old');
  write(path.join(canonical, 'lib', 'old.js'), 'old');
  write(path.join(canonical, 'customer-notes.txt'), 'keep');
  write(path.join(data, 'config.json'), '{"fixture":"secret-not-real"}');
  write(path.join(data, 'logs', 'old.log'), 'keep');
  write(path.join(app, '.upgrading'), 'busy');
  child = spawn(process.execPath, [path.join(app, 'hub.js')], { windowsHide: true });
  await new Promise(resolve => child.stdout.once('data', resolve));
  const code = ps(`. ${quote(path.join(installer, 'windows-common.ps1'))}; @(Get-HubProcesses ${quote(app)}).ProcessId | ConvertTo-Json -Compress`);
  assert.ok([].concat(JSON.parse(code)).includes(child.pid));
  const ended = new Promise(resolve => child.once('exit', resolve));
  ps(`. ${quote(path.join(installer, 'windows-common.ps1'))}; Stop-HubProcesses ${quote(app)}`);
  await ended;
  console.log('✓ 升级前按完整应用路径停止旧进程，不匹配其他 Node 服务');
  finish();
  assert.ok(!fs.existsSync(path.join(canonical, 'hub.js')));
  assert.ok(!fs.existsSync(path.join(canonical, 'package.json')));
  assert.ok(!fs.existsSync(path.join(canonical, 'lib')));
  assert.ok(fs.existsSync(path.join(canonical, 'customer-notes.txt')));
  assert.ok(fs.existsSync(path.join(data, 'config.json')));
  assert.ok(fs.existsSync(path.join(data, 'logs', 'old.log')));
  assert.ok(!fs.existsSync(path.join(app, '.upgrading')));
  console.log('✓ 清理另一旧安装副本，仅保留新版；保留配置、日志和非程序文件');
  finish(true);
  assert.ok(!fs.existsSync(path.join(data, 'config.json')));
  assert.ok(!fs.existsSync(path.join(data, 'logs')));
  assert.ok(fs.existsSync(path.join(app, 'hub.js')));
  console.log('✓ 选择清空时移除应用数据，新版程序保留');
  const outside = path.join(fixture, 'outside.txt'); write(outside, 'must keep');
  assert.throws(() => ps(`. ${quote(path.join(installer, 'windows-common.ps1'))}; Remove-HubChild ${quote(app)} '..\\outside.txt'`));
  assert.equal(fs.readFileSync(outside, 'utf8'), 'must keep');
  console.log('✓ 清理拒绝越界路径');

  // 卸载撤销 Funnel：用假的 tailscale 命令记录调用，绝不触碰本机真实 Tailscale。
  const fake = path.join(fixture, 'fake-tailscale');
  const fakeExe = path.join(fake, 'tailscale.cmd');
  write(fakeExe, '@echo off\r\necho %*>>"%~dp0calls.txt"\r\nif "%2"=="status" type "%~dp0status.json"\r\nexit /b 0\r\n');
  write(path.join(data, 'config.json'), JSON.stringify({ ports: { proxy: 18091 }, entrances: { tailscale: { publicPort: 10000 } } }));
  const funnelCase = status => {
    write(path.join(fake, 'status.json'), JSON.stringify(status));
    fs.rmSync(path.join(fake, 'calls.txt'), { force: true });
    const result = ps(`. ${quote(path.join(installer, 'windows-common.ps1'))}; Remove-HubFunnel ${quote(data)} ${quote(fakeExe)}`).trim();
    const calls = fs.existsSync(path.join(fake, 'calls.txt')) ? fs.readFileSync(path.join(fake, 'calls.txt'), 'utf8') : '';
    return { result, calls };
  };
  let r = funnelCase({ Web: { 'fixture.ts.net:10000': { Handlers: { '/': { Proxy: 'http://127.0.0.1:18091' } } } }, AllowFunnel: { 'fixture.ts.net:10000': true } });
  assert.equal(r.result, 'removed'); assert.match(r.calls, /funnel --https=10000 18091 off/);
  r = funnelCase({});
  assert.equal(r.result, 'absent'); assert.ok(!/off/.test(r.calls));
  r = funnelCase({ Web: { 'fixture.ts.net:10000': { Handlers: { '/': { Proxy: 'http://127.0.0.1:9999' } } } } });
  assert.equal(r.result, 'other-service'); assert.ok(!/off/.test(r.calls));
  console.log('✓ 卸载按配置端口撤销本应用的 Funnel 映射，不动其他服务');

  const logDir = path.join(fixture, 'logs');
  write(path.join(logDir, 'big.log'), 'x'.repeat(2048)); write(path.join(logDir, 'big.log.1'), 'older');
  write(path.join(logDir, 'small.log'), 'tiny');
  ps(`. ${quote(path.join(installer, 'windows-common.ps1'))}; Step-HubLog ${quote(path.join(logDir, 'big.log'))} 1024; Step-HubLog ${quote(path.join(logDir, 'small.log'))} 1024; Step-HubLog ${quote(path.join(logDir, 'missing.log'))} 1024`);
  assert.ok(!fs.existsSync(path.join(logDir, 'big.log')));
  assert.equal(fs.readFileSync(path.join(logDir, 'big.log.1'), 'utf8').length, 2048, '超限日志滚动为 .1，覆盖更早的一份');
  assert.equal(fs.readFileSync(path.join(logDir, 'small.log'), 'utf8'), 'tiny');
  console.log('✓ 启动前按大小滚动日志，未超限和不存在的日志不受影响');
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => {
  if (child && child.exitCode === null) child.kill();
  // This generated fixture is the only recursive test cleanup target.
  const resolved = fs.realpathSync(fixture);
  assert.equal(path.dirname(resolved).toLowerCase(), fs.realpathSync(os.tmpdir()).toLowerCase());
  assert.ok(path.basename(resolved).startsWith('ima-upgrade-test-'));
  fs.rmSync(resolved, { recursive: true, force: true });
});
