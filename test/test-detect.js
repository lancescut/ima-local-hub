'use strict';
const assert = require('assert/strict');
const { firstPathLine } = require('../lib/detect');
const tests = [];
const T = (name, fn) => tests.push({ name, fn });

T('where 多行命中取首行并剥离 Windows 行尾 CR', () => {
  assert.equal(firstPathLine('C:\\Program Files\\TailscaleIPN\\tailscale.exe\r\nD:\\other\\tailscale.exe\r\n'), 'C:\\Program Files\\TailscaleIPN\\tailscale.exe');
});
T('which 单行输出原样返回', () => {
  assert.equal(firstPathLine('/opt/homebrew/bin/tailscale\n'), '/opt/homebrew/bin/tailscale');
  assert.equal(firstPathLine('  /usr/bin/cloudflared  '), '/usr/bin/cloudflared');
});
T('cloudflared 优先使用应用目录中经校验的副本，PATH 排在最后', async () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const { findCloudflared, cloudflaredPaths } = require('../lib/detect');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ima-detect-test-'));
  try {
    const bundled = cloudflaredPaths(root)[0];
    assert.ok(bundled.startsWith(path.join(root, 'bin')));
    fs.mkdirSync(path.dirname(bundled), { recursive: true }); fs.writeFileSync(bundled, '');
    assert.equal(await findCloudflared(root), bundled);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
T('空输出返回 null 而不是空路径', () => {
  assert.equal(firstPathLine(''), null);
  assert.equal(firstPathLine('  \r\n\r\n'), null);
});

(async () => {
  let failed = 0;
  for (const { name, fn } of tests) { try { await fn(); console.log('✓ ' + name); } catch (e) { failed++; console.error('✗ ' + name, e); } }
  console.log(`${tests.length - failed}/${tests.length} DETECT TESTS PASSED`); process.exitCode = failed ? 1 : 0;
})();
