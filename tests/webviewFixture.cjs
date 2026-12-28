// 本地面板交互夹具：真实 HTML、CSS、Webview 代码，模拟扩展端消息。
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { loadSource } = require('./helpers.cjs');
const root = path.resolve(__dirname, '..');
const { buildHtml } = loadSource('src/panel/html.ts', { Uri: { joinPath: (...parts) => parts.join('/') } });
const commits = Array.from({ length: 180 }, (_, index) => ({
  hash: (index + 1).toString(16).padStart(40, '0'), shortHash: (index + 1).toString(16).padStart(7, '0'),
  parents: [], author: index === 90 ? 'huangmingbo' : 'Jiangls', email: 'author@example.test',
  date: '2025-06-03T16:07:00+08:00', subject: index === 90 ? 'feat: 基础广告应用提频报表数据小时表切换' : `提交 ${index + 1}`,
  refs: [], graph: { nodeLane: 0, nodeColor: 1, laneCount: 1, lines: [] },
}));
const files = [
  ...Array.from({ length: 60 }, (_, index) => ({ name: `File${index}.ts`, path: `File${index}.ts`, type: 'file', status: 'M' })),
  { name: 'src/main/resources/mapper/ad', path: 'src/main/resources/mapper/ad', type: 'dir', children: [
    { name: 'AdPortfolioEffectMapper.xml', path: 'src/main/resources/mapper/ad/AdPortfolioEffectMapper.xml', type: 'file', status: 'M' },
    { name: 'CommonTimeTargetingEffectMapper.xml', path: 'src/main/resources/mapper/ad/CommonTimeTargetingEffectMapper.xml', type: 'file', status: 'M' },
    { name: '新 "文件".ts', path: 'src/新 "文件".ts', oldPath: 'src/旧 "文件".ts', type: 'file', status: 'R' },
  ] },
];
const data = JSON.stringify({ commits, files });
const script = `
const fixture = ${data};
window.fixtureMessages = [];
function host(message) { window.postMessage(message, '*'); }
window.acquireVsCodeApi = () => ({
  postMessage(message) {
    window.fixtureMessages.push(message);
    if (message.type === 'ready') setTimeout(() => {
      host({ type: 'init', repoName: 'example-repo', currentRef: 'main', branches: [{ name: 'main', isCurrent: true, isRemote: false, ahead: 2, behind: 0 }, { name: 'feature/refined-git-log', isCurrent: false, isRemote: false, ahead: 0, behind: 0 }, { name: 'origin/main', isCurrent: false, isRemote: true, ahead: 0, behind: 0 }] });
      host({ type: 'commits', ref: 'main', rows: fixture.commits, hasMore: false, reset: true, filter: null });
    }, 0);
    if (message.type === 'selectCommit') setTimeout(() => host({ type: 'files', hash: message.hash, files: fixture.files, fileCount: 63 }), 60);
  }, getState() {}, setState() {},
});
window.addEventListener('DOMContentLoaded', () => {
  const actions = [
    ['fixture-a', '定位文件 A', 'src/main/resources/mapper/ad/AdPortfolioEffectMapper.xml'],
    ['fixture-b', '同提交文件 B', 'src/main/resources/mapper/ad/CommonTimeTargetingEffectMapper.xml'],
    ['fixture-rename', '定位旧文件名', 'src/旧 "文件".ts'],
  ];
  const head = document.querySelector('.log-head');
  for (const [id, title, file] of actions) {
    const button = document.createElement('button'); button.id = id; button.textContent = title;
    button.addEventListener('click', () => host({ type: 'revealCommit', hash: fixture.commits[90].hash, file }));
    head.appendChild(button);
  }
});`;
const html = buildHtml({ cspSource: "'self'", asWebviewUri: (uri) => uri }, '', 'fixture')
  .replace('</head>', `<script nonce="fixture">${script}</script></head>`);
const server = http.createServer((req, res) => {
  if (req.url === '/') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); return res.end(html); }
  if (!['/media/style.css', '/dist/webview/main.js'].includes(req.url)) { res.statusCode = 404; return res.end(); }
  res.setHeader('Content-Type', req.url.endsWith('.css') ? 'text/css' : 'application/javascript');
  res.end(fs.readFileSync(path.join(root, req.url)));
});
server.listen(0, '127.0.0.1', () => console.log(`http://127.0.0.1:${server.address().port}`));
