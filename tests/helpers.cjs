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
    Buffer, process, URLSearchParams, setTimeout, clearTimeout,
  }, { filename });
  return module.exports;
}

module.exports = { loadSource };
