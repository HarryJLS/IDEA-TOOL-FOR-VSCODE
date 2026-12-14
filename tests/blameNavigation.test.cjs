const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadSource } = require('./helpers.cjs');

function harness() {
  const messages = [];
  const listeners = {};
  const disposable = { dispose() {} };
  const panel = {
    visible: true, viewColumn: 2,
    webview: {
      cspSource: 'test', asWebviewUri: (uri) => uri,
      postMessage: async (message) => { messages.push(message); return true; },
      onDidReceiveMessage: () => disposable,
    },
    onDidChangeViewState: (fn) => { listeners.viewState = fn; return disposable; },
    onDidDispose: (fn) => { listeners.dispose = fn; return disposable; },
    reveal() { this.visible = true; },
    dispose() { listeners.dispose(); },
  };
  const vscode = {
    workspace: { getConfiguration: () => ({ get: (name, fallback) => {
      if (name === 'autoRefresh' || name === 'openInBelowGroup') return false;
      return fallback;
    } }) },
    window: { createWebviewPanel: () => panel },
    ViewColumn: { Active: -1, One: 1, Two: 2 },
    Uri: { joinPath: (...parts) => parts.join('/') },
  };
  const { GitLogPanel } = loadSource('src/panel/gitLogPanel.ts', vscode);
  const a = 'a'.repeat(40), b = 'b'.repeat(40), c = 'c'.repeat(40);
  const log = (hash, parents) => [hash, hash.slice(0, 7), parents.join(' '), 'Author',
    'author@example.test', '2026-12-05T10:00:00+08:00', '', `commit ${hash[0]}`].join('\x1f') + '\x1e';
  const calls = [];
  let deferred;
  const git = {
    root: '/test/repo',
    async run(args) {
      calls.push(args);
      if (args[0] === 'for-each-ref') return `refs/heads/main\x1faaaaaaa\x1f\x1f\x1f*\x1e`;
      if (args[0] === 'log') {
        if (args[1] === c && deferred) await deferred.promise;
        return args[1] === c ? log(c, []) : log(a, [b]) + log(b, [c]);
      }
      if (args[0] === 'diff-tree') return 'M\0code.ts\0';
      throw new Error(`Unexpected git command: ${args.join(' ')}`);
    },
  };
  return { GitLogPanel, panel, listeners, messages, git, calls, a, b, c,
    defer() {
      let resolve;
      const promise = new Promise((r) => { resolve = r; });
      deferred = { promise, resolve };
      return resolve;
    },
    async open(hash, file) {
      await GitLogPanel.show(git, git.root, '/extension', { appendLine() {} }, hash, true, file);
      await GitLogPanel.current.handleMessage({ type: 'ready' });
    },
  };
}

test('blame selection reuses loaded history and the existing file-change and diff state', async () => {
  const h = harness();
  await h.open();
  const before = h.calls.filter((args) => args[0] === 'log').length;
  await h.GitLogPanel.show(h.git, h.git.root, '/extension', {}, h.b, true, 'code.ts');
  assert.equal(h.calls.filter((args) => args[0] === 'log').length, before);
  assert.equal(h.messages.at(-1).type, 'revealCommit');
  assert.equal(h.messages.at(-1).hash, h.b);
  assert.equal(h.messages.at(-1).file, 'code.ts');
  await h.GitLogPanel.current.handleMessage({ type: 'selectCommit', hash: h.b, parents: [h.c] });
  assert.equal(h.messages.at(-1).fileCount, 1);
  assert.equal(h.GitLogPanel.current.diffState.hash, h.b);
  assert.ok(h.calls.some((args) => args[0] === 'diff-tree' && args.includes(h.c) && args.includes(h.b)));
  h.GitLogPanel.disposeAll();
});

test('older commits and hidden webviews receive selection after loading the target history', async () => {
  const h = harness();
  await h.open(h.c, '旧 文件.ts');
  assert.equal(h.messages.at(-1).hash, h.c);
  assert.equal(h.messages.at(-1).type, 'revealCommit');
  assert.equal(h.messages.at(-1).file, '旧 文件.ts');
  h.panel.visible = false;
  h.listeners.viewState({ webviewPanel: h.panel });
  h.messages.length = 0;
  await h.GitLogPanel.show(h.git, h.git.root, '/extension', {}, h.b, true);
  assert.equal(h.messages.length, 0);
  await h.GitLogPanel.current.handleMessage({ type: 'ready' });
  assert.equal(h.messages.at(-1).type, 'revealCommit');
  assert.equal(h.messages.at(-1).hash, h.b);
  h.GitLogPanel.disposeAll();
});

test('selecting different files in the same commit sends the latest exact path without reloading history', async () => {
  const h = harness();
  await h.open();
  const logCount = h.calls.filter((args) => args[0] === 'log').length;
  await h.GitLogPanel.show(h.git, h.git.root, '/extension', {}, h.b, true, 'first/code.ts');
  await h.GitLogPanel.show(h.git, h.git.root, '/extension', {}, h.b, true, 'second/code.ts');
  const selected = h.messages.filter((msg) => msg.type === 'revealCommit');
  assert.equal(selected.length, 2);
  assert.equal(selected[0].file, 'first/code.ts');
  assert.equal(selected[1].file, 'second/code.ts');
  assert.equal(h.calls.filter((args) => args[0] === 'log').length, logCount);
  h.GitLogPanel.disposeAll();
});

test('a slow older-commit request cannot replace a subsequent blame selection', async () => {
  const h = harness();
  await h.open();
  const resolve = h.defer();
  h.messages.length = 0;
  const slow = h.GitLogPanel.show(h.git, h.git.root, '/extension', {}, h.c, true);
  await h.GitLogPanel.show(h.git, h.git.root, '/extension', {}, h.b, true);
  resolve();
  await slow;
  const selected = h.messages.filter((msg) => msg.type === 'revealCommit');
  assert.equal(selected.length, 1);
  assert.equal(selected[0].hash, h.b);
  const lastPage = h.messages.filter((msg) => msg.type === 'commits').at(-1);
  assert.ok(!lastPage || lastPage.ref !== h.c, 'stale history must not clear the latest selection');
  h.GitLogPanel.disposeAll();
});
