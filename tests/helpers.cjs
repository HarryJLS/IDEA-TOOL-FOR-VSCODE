const esbuild = require('esbuild');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

function loadSource(file, vscode) {
  const filename = path.resolve(__dirname, '..', file);
  const { outputFiles } = esbuild.buildSync({
    entryPoints: [filename], bundle: true, platform: 'node', format: 'cjs',
    write: false, external: ['vscode'],
  });
  const module = { exports: {} };
  const realRequire = createRequire(filename);
  vm.runInNewContext(outputFiles[0].text, {
    module, exports: module.exports,
    require: (name) => name === 'vscode' ? vscode : realRequire(name),
    // AbortController：页面逻辑用它取消被新请求取代的 git 扫描
    // TextDecoder / TextEncoder：读取 VS Code 主题文件与测试夹具编码
    Buffer, process, URLSearchParams, setTimeout, clearTimeout, AbortController, TextDecoder, TextEncoder,
  }, { filename });
  return module.exports;
}

module.exports = { loadSource };
