'use strict';
// 扫描可达 Git 历史及当前未忽略文件；只输出规则与路径，绝不回显命中内容。
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const root = path.join(__dirname, '..');
const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).trim();
const rules = [
  ['hub-key', /sk-hub-[a-f0-9]{32}\b/],
  ['private-key', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})\b/],
  ['cloud-access-key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ['openai-key', /\bsk-(?:proj-|svcacct-)[A-Za-z0-9_-]{40,}\b/]
];
const findings = [];
function scan(buffer, location) {
  if (buffer.includes(0)) return;
  const text = buffer.toString('utf8');
  for (const [rule, pattern] of rules) if (pattern.test(text)) findings.push({ rule, location });
}
const objects = git(['rev-list', '--objects', '--all']).split('\n').filter(Boolean);
let historyBlobs = 0;
for (const line of objects) {
  const space = line.indexOf(' '), oid = space < 0 ? line : line.slice(0, space), name = space < 0 ? '' : line.slice(space + 1);
  if (git(['cat-file', '-t', oid]) !== 'blob') continue;
  historyBlobs++;
  scan(execFileSync('git', ['cat-file', 'blob', oid], { cwd: root, maxBuffer: 32 * 1024 * 1024 }), `${oid.slice(0, 12)}:${name}`);
}
const files = git(['ls-files', '--cached', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
let worktreeFiles = 0;
for (const file of new Set(files)) {
  const absolute = path.resolve(root, file);
  if (!absolute.startsWith(path.resolve(root) + path.sep) || !fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) continue;
  worktreeFiles++; scan(fs.readFileSync(absolute), `worktree:${file}`);
}
console.log(JSON.stringify({ head: git(['rev-parse', 'HEAD']), commits: Number(git(['rev-list', '--all', '--count'])), historyBlobs, worktreeFiles, rules: rules.map(([name]) => name), findings }, null, 2));
process.exitCode = findings.length ? 1 : 0;
