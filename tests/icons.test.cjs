const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadSource } = require('./helpers.cjs');

const { fileIcon, folderIconPair } = loadSource('src/webview/icons.ts');

function assertValidSvg(svg, label) {
  assert.equal(typeof svg, 'string', `${label} should return SVG string`);
  assert.ok(svg.startsWith('<svg viewBox="0 0 16 16" width="16" height="16"'), `${label} should be 16x16 SVG`);
  assert.ok(svg.endsWith('</svg>'), `${label} should close </svg>`);
  assert.ok(!svg.includes('<defs'), `${label} should not use <defs> to avoid duplicate DOM ids`);
  assert.ok(!/\bid=/.test(svg), `${label} should not define SVG id attributes`);
}

test('fileIcon provides distinct official IDE icons for Go, Java, Rust, Python, and Frontend ecosystems', () => {
  const samples = [
    // Go (GoLand)
    'main.go',
    'go.mod',
    'go.sum',
    // Java / JVM (IntelliJ IDEA)
    'Application.java',
    'Main.kt',
    'pom.xml',
    'build.gradle.kts',
    'schema.sql',
    'application.properties',
    'logback.xml',
    // Rust (RustRover)
    'lib.rs',
    'Cargo.toml',
    'rustfmt.toml',
    // Python (PyCharm)
    'app.py',
    'notebook.ipynb',
    // Frontend (WebStorm)
    'index.ts',
    'types.d.ts',
    'App.tsx',
    'index.js',
    'App.jsx',
    'Home.vue',
    'Counter.svelte',
    'index.html',
    'styles.css',
    'theme.scss',
    'vars.less',
    'data.json',
    'package.json',
    'package-lock.json',
    'yarn.lock',
    'pnpm-lock.yaml',
    'vite.config.ts',
    'eslint.config.mjs',
    'tailwind.config.ts',
    'logo.svg',
    // DevOps / Git / Docs / Shell
    'Dockerfile',
    '.gitignore',
    'README.md',
    'ci.yml',
    'deploy.sh',
    '.env.local',
    'unknown.xyz',
  ];

  const byFile = new Map();
  for (const name of samples) {
    const svg = fileIcon(name);
    assertValidSvg(svg, name);
    byFile.set(name, svg);
  }

  // 所有核心语言与专用配置文件图标彼此可区分（不再共用同一 </> 或 {} 形状）
  const uniqueCore = [
    'main.go',
    'go.mod',
    'go.sum',
    'Application.java',
    'Main.kt',
    'pom.xml',
    'build.gradle.kts',
    'lib.rs',
    'Cargo.toml',
    'rustfmt.toml',
    'app.py',
    'notebook.ipynb',
    'index.ts',
    'types.d.ts',
    'App.tsx',
    'index.js',
    'App.jsx',
    'Home.vue',
    'Counter.svelte',
    'index.html',
    'styles.css',
    'theme.scss',
    'vars.less',
    'data.json',
    'package.json',
    'package-lock.json',
    'vite.config.ts',
    'eslint.config.mjs',
    'tailwind.config.ts',
    'Dockerfile',
    '.gitignore',
    'README.md',
    'ci.yml',
    'deploy.sh',
    'unknown.xyz',
  ];

  const uniqueSvgs = new Set(uniqueCore.map((n) => byFile.get(n)));
  assert.equal(uniqueSvgs.size, uniqueCore.length, 'each core language/tool should have a distinct icon');
});

test('fileIcon matches compound names and case-insensitive filenames', () => {
  assert.equal(fileIcon('DOCKERFILE.prod'), fileIcon('Dockerfile'));
  assert.equal(fileIcon('docker-compose.dev.yaml'), fileIcon('Dockerfile'));
  assert.equal(fileIcon('tsconfig.app.json'), fileIcon('main.ts'));
  assert.equal(fileIcon('requirements-dev.txt'), fileIcon('main.py'));
  assert.equal(fileIcon('env.d.mts'), fileIcon('types.d.ts'));
  assert.equal(fileIcon('.env.production'), fileIcon('.env'));
});

test('folderIconPair returns valid 16x16 closed and open SVGs with semantic colors', () => {
  for (const dir of ['src', 'tests', 'docs', 'assets', 'dist', 'regular']) {
    const pair = folderIconPair(dir);
    assertValidSvg(pair.closed, `folder(${dir}).closed`);
    assertValidSvg(pair.open, `folder(${dir}).open`);
    assert.notEqual(pair.closed, pair.open);
  }
  assert.notEqual(folderIconPair('src').closed, folderIconPair('regular').closed);
  assert.notEqual(folderIconPair('tests').closed, folderIconPair('regular').closed);
});
