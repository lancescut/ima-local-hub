'use strict';
// 为子进程构造隔离环境。Windows 环境变量名不区分大小写，而 Node 在 Windows 上
// 对重复键（如 PROGRAMDATA 与 ProgramData）去重时保留排序靠前的一个，
// 直接 { ...process.env, ProgramData: tmp } 可能让覆盖失效、写到真实数据目录。
const os = require('os');
const path = require('path');

function isolatedEnv(overrides) {
  const names = new Set(Object.keys(overrides).map(k => k.toUpperCase()));
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!names.has(k.toUpperCase())) env[k] = v;
  return Object.assign(env, overrides);
}

// 所有测试数据目录必须位于系统临时目录之下，否则拒绝继续。
function assertTempPath(p) {
  const tmp = path.resolve(os.tmpdir()).toLowerCase() + path.sep;
  if (!path.resolve(p).toLowerCase().startsWith(tmp)) throw new Error(`拒绝在临时目录之外运行测试: ${p}`);
  return p;
}

module.exports = { isolatedEnv, assertTempPath };
