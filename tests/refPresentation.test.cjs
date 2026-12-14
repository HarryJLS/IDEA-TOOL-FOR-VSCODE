const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadSource } = require('./helpers.cjs');
const { refPresentation } = loadSource('src/webview/refPresentation.ts');
const branches = [
  { name: 'main', isRemote: false },
  { name: 'feature/login', isRemote: false },
  { name: 'origin/local', isRemote: false },
  { name: 'origin/main', isRemote: true },
  { name: 'upstream/main', isRemote: true },
];

test('HEAD and local/remote refs use distinct kinds, even with slash-containing local names', () => {
  assert.equal(refPresentation('HEAD -> main', branches).kind, 'head');
  assert.equal(refPresentation('HEAD', branches).kind, 'head');
  assert.equal(refPresentation('main', branches).kind, 'branch');
  assert.equal(refPresentation('feature/login', branches).kind, 'branch');
  assert.equal(refPresentation('origin/local', branches).kind, 'branch');
  assert.equal(refPresentation('origin/main', branches).kind, 'remote');
  assert.equal(refPresentation('upstream/HEAD', branches).kind, 'remote');
  assert.equal(refPresentation('tag: release/v1', branches).kind, 'tag');
  assert.equal(refPresentation('unknown/local', []).kind, 'branch');
});
