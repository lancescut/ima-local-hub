'use strict';
function isSupportedRuntime(version = process.versions.node) {
  const parts = String(version).replace(/^v/, '').split('.').map(Number);
  if (parts.length !== 3 || parts.some(n => !Number.isInteger(n))) return false;
  const [major, minor, patch] = parts;
  if (major === 22) return minor > 23 || (minor === 23 && patch >= 4);
  if (major === 24) return minor > 22 || (minor === 22 && patch >= 1);
  return major > 26 || (major === 26 && (minor > 12 || (minor === 12 && patch >= 1)));
}
module.exports = { isSupportedRuntime };
