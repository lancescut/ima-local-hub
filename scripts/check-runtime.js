'use strict';
if (!require('../lib/runtime').isSupportedRuntime()) {
  console.error('请更新 Node.js 至 22.23.4 / 24.22.1 / 26.12.1 或对应分支的后续补丁版本');
  process.exitCode = 1;
}
