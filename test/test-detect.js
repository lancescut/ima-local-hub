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
T('空输出返回 null 而不是空路径', () => {
  assert.equal(firstPathLine(''), null);
  assert.equal(firstPathLine('  \r\n\r\n'), null);
});

(async () => {
  let failed = 0;
  for (const { name, fn } of tests) { try { await fn(); console.log('✓ ' + name); } catch (e) { failed++; console.error('✗ ' + name, e); } }
  console.log(`${tests.length - failed}/${tests.length} DETECT TESTS PASSED`); process.exitCode = failed ? 1 : 0;
})();
