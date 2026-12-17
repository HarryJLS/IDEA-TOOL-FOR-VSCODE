const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadSource } = require('./helpers.cjs');

const plain = value => JSON.parse(JSON.stringify(value));
const { computeDiffChanges, splitLines } = loadSource('src/git/diffHunks.ts', {});
const { adjacentChangeIndex, changeAtLine, mapDiffLine, visibleDiffChanges } = loadSource('src/webview/diffLayout.ts', {});

test('IDEA Diff preserves zero-length insertion/deletion ranges, including EOF and empty files', () => {
  assert.deepEqual(plain(computeDiffChanges('a\nb', 'a\nx\nb')), [{ originalStart: 1, originalEnd: 1, modifiedStart: 1, modifiedEnd: 2 }]);
  assert.deepEqual(plain(computeDiffChanges('a\nx\nb', 'a\nb')), [{ originalStart: 1, originalEnd: 2, modifiedStart: 1, modifiedEnd: 1 }]);
  assert.deepEqual(plain(computeDiffChanges('a', 'a\nb')), [{ originalStart: 1, originalEnd: 1, modifiedStart: 1, modifiedEnd: 2 }]);
  assert.deepEqual(plain(computeDiffChanges('', 'a\nb')), [{ originalStart: 0, originalEnd: 0, modifiedStart: 0, modifiedEnd: 2 }]);
  assert.deepEqual(plain(computeDiffChanges('a\nb', '')), [{ originalStart: 0, originalEnd: 2, modifiedStart: 0, modifiedEnd: 0 }]);
  assert.deepEqual(plain(computeDiffChanges('', '')), []);
  assert.deepEqual(plain(computeDiffChanges('a\r\nb', 'a\nb')), []);
});

test('IDEA Diff ranges reconstruct modified text across mixed edits and bounded Myers fallback', () => {
  let seed = 719;
  const random = n => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed % n; };
  for (let round = 0; round < 200; round++) {
    const left = Array.from({ length: random(60) }, () => `line ${random(30)}`);
    const right = [...left];
    for (let edit = 0; edit < 8; edit++) right.splice(random(right.length + 1), random(4), ...Array.from({ length: random(4) }, () => `new ${random(50)}`));
    const changes = computeDiffChanges(left.join('\n'), right.join('\n'));
    const reconstructed = [...left];
    for (const change of [...changes].reverse()) reconstructed.splice(change.originalStart, change.originalEnd - change.originalStart, ...right.slice(change.modifiedStart, change.modifiedEnd));
    assert.deepEqual(reconstructed, right);
    for (let i = 1; i < changes.length; i++) {
      assert.ok(changes[i].originalStart >= changes[i - 1].originalEnd);
      assert.ok(changes[i].modifiedStart >= changes[i - 1].modifiedEnd);
    }
  }
  const original = Array.from({ length: 2000 }, (_, i) => `left${i}`).join('\n');
  const modified = Array.from({ length: 2000 }, (_, i) => `right${i}`).join('\n');
  assert.deepEqual(plain(computeDiffChanges(original, modified)), [{ originalStart: 0, originalEnd: 2000, modifiedStart: 0, modifiedEnd: 2000 }]);
});

test('continuous Diff scrolling maps equal lines and interpolates unequal change blocks in both directions', () => {
  const changes = computeDiffChanges('a\nb\nc\nd', 'a\nx\ny\nz\nd');
  assert.equal(mapDiffLine(changes, 0.5, true), 0.5);
  assert.equal(mapDiffLine(changes, 2, true), 2.5);
  assert.equal(mapDiffLine(changes, 3, true), 4);
  assert.equal(mapDiffLine(changes, 4, false), 3);
  assert.equal(mapDiffLine(changes, 5, true), 6);
  for (let line = 0; line < 6; line += 0.125) assert.ok(mapDiffLine(changes, line + 0.125, true) >= mapDiffLine(changes, line, true));
  const inserted = computeDiffChanges('a\nb', 'a\nx\ny\nb');
  assert.equal(mapDiffLine(inserted, 1, true), 3);
  assert.equal(mapDiffLine(inserted, 2, false), 1);
  assert.equal(mapDiffLine([], 17.25, false), 17.25);
});

test('connection rendering visits only changes touching either viewport in large histories', () => {
  const changes = Array.from({ length: 20000 }, (_, i) => ({ originalStart: i * 10, originalEnd: i * 10 + 2, modifiedStart: i * 12, modifiedEnd: i * 12 + 4 }));
  assert.deepEqual(plain(visibleDiffChanges(changes, 10000, 10025, 12000, 12025)), [1000, 1001, 1002]);
  assert.deepEqual(plain(visibleDiffChanges(changes, 0, 5, 12000, 12005)), [0, 1000]);
});

function harness() {
  const panels = [];
  const commands = [];
  const changes = [];
  const settingsChanges = [];
  const scopes = [];
  const config = {};
  const disposable = { dispose() {} };
  const uri = (scheme, path, query = '') => ({ scheme, path, query, toString: () => `${scheme}:${path}?${query}` });
  const vscode = {
    Uri: { joinPath: (base, ...parts) => `${base}/${parts.join('/')}`, file: file => uri('file', file) },
    Range: class { constructor(...args) { this.args = args; } },
    ViewColumn: { Active: -1 },
    workspace: {
      getConfiguration: (section, scope) => { scopes.push([section, scope]); return { get: (name, fallback) => config[name] ?? fallback }; },
      onDidChangeConfiguration: fn => { settingsChanges.push(fn); return disposable; },
      onDidChangeTextDocument: fn => { changes.push(fn); return disposable; },
      openTextDocument: async value => ({ getText: () => value.text ?? '', uri: value, lineCount: 3 }),
    },
    commands: { executeCommand: async (...args) => commands.push(args) },
    window: {
      tabGroups: { all: [] },
      visibleTextEditors: [],
      showTextDocument: async (...args) => commands.push(['source', ...args]),
      createWebviewPanel: (viewType, title, viewColumn, options) => {
        const posted = [];
        let receive;
        let closed;
        let state;
        const panel = {
          viewType, title, viewColumn, options, active: true, visible: true, posted,
          webview: {
            asWebviewUri: value => value, cspSource: 'vscode-resource:',
            postMessage: async msg => { posted.push(msg); return true; },
            onDidReceiveMessage: fn => { receive = fn; return disposable; },
          },
          onDidDispose: fn => { closed = fn; return disposable; },
          onDidChangeViewState: fn => { state = fn; return disposable; },
          reveal: () => { panel.active = true; panel.visible = true; },
          dispose: () => closed(),
          send: async message => { receive(message); await new Promise(resolve => setTimeout(resolve, 5)); },
          hide: () => { panel.active = false; panel.visible = false; state({ webviewPanel: panel }); },
        };
        panels.push(panel);
        return panel;
      },
    },
  };
  const navigator = { bindCustomHost() {}, openAdjacentCustomDiff: async () => true };
  const { IdeaDiffPanel } = loadSource('src/panel/ideaDiffPanel.ts', vscode);
  const service = new IdeaDiffPanel('/extension', navigator, { appendLine() {} });
  const request = (file, git, rightText = 'new') => ({
    info: { leftUri: uri('git-jetlog', `/${encodeURIComponent(file)}`, `sha=${'a'.repeat(40)}`), rightUri: { ...uri('file', `/${file}`), text: rightText }, filePath: file, index: 0, total: 2 },
    source: 'log', title: file, token: 0, git,
  });
  return { panels, commands, config, vscode, service, request, changes, navigator, settingsChanges, scopes };
}

test('IDEA Diff reuses one page, restores hidden contexts, reads exact paths and isolates repository caches', async t => {
  const h = harness(); t.after(() => h.service.dispose());
  const reads = [];
  const git = root => ({ root, run: async args => { reads.push([root, args]); return root; } });
  await h.service.open(h.request('空 格%#.py', git('/repo-a')));
  await h.panels[0].send({ type: 'ready' });
  const content = () => h.panels[0].posted.filter(msg => msg.type === 'content').at(-1);
  assert.equal(content().original, '/repo-a');
  assert.equal(content().modified, 'new');
  assert.equal(reads[0][1][1], `${'a'.repeat(40)}:空 格%#.py`);
  await h.service.open(h.request('空 格%#.py', git('/repo-b')));
  assert.equal(h.panels.length, 1);
  assert.equal(content().original, '/repo-b');
  h.panels[0].hide();
  assert.equal(h.service.isActive(), false);
  await h.panels[0].send({ type: 'ready' });
  assert.equal(content().original, '/repo-b');
  h.service.navigate(1);
  assert.notEqual(h.panels[0].posted.at(-1).type, 'navigate');
});

test('IDEA Diff rejects stale reads and messages, respects pinned tabs and the native setting', async t => {
  const h = harness(); t.after(() => h.service.dispose());
  let release;
  const slow = h.service.open(h.request('slow.py', { root: '/repo', run: () => new Promise(resolve => { release = resolve; }) }));
  await h.service.open(h.request('fast.py', { root: '/repo', run: async () => 'fast' }));
  release('slow'); await slow;
  await h.panels[0].send({ type: 'ready' });
  assert.equal(h.panels[0].posted.find(msg => msg.type === 'content').filePath, 'fast.py');
  await h.panels[0].send({ type: 'native', id: 17 });
  assert.equal(h.commands.length, 0);
  await h.panels[0].send({ type: 'native', id: 0 });
  assert.equal(h.commands[0][0], 'vscode.diff');
  h.vscode.window.tabGroups.all = [{ viewColumn: -1, tabs: [{ label: 'fast.py', isPinned: true }] }];
  await h.service.open(h.request('another.py', { root: '/repo', run: async () => 'another' }));
  assert.equal(h.panels.length, 2);
  h.config.diffView = 'native';
  assert.equal(await h.service.open(h.request('native.py', {})), false);
});

test('oversized or binary previews show a recoverable error after readiness instead of a fake text diff', async t => {
  const h = harness(); t.after(() => h.service.dispose());
  await h.service.open(h.request('big.py', { root: '/repo', run: async () => '' }, 'a'.repeat(1500001)));
  await h.panels[0].send({ type: 'ready' });
  assert.match(h.panels[0].posted.at(-1).message, /1.5 MB/);
  assert.ok(!h.panels[0].posted.some(msg => msg.type === 'content'));
  await h.service.open(h.request('binary.py', { root: '/repo', run: async () => '' }, '\0binary'));
  assert.match(h.panels[0].posted.at(-1).message, /二进制/);
});

test('custom Diff navigation shares the registered file source and rejects outdated comparison sessions', async t => {
  const h = harness(); t.after(() => h.service.dispose());
  const { DiffNavigator } = loadSource('src/provider/diffNavigator.ts', h.vscode);
  const navigator = new DiffNavigator(); t.after(() => navigator.dispose());
  const info = h.request('a.py', {}).info;
  const next = { ...h.request('b.py', {}).info, custom: true };
  const calls = [];
  navigator.bindCustomHost({ isActive: () => true, navigate: delta => calls.push(['navigate', delta]), reveal: (value, edge) => { calls.push(['reveal', value.filePath, edge]); return true; } });
  navigator.registerSource({ id: 'log', getCurrentDiff: () => info,
    syncFromTab: (left, right) => left.toString() === info.leftUri.toString() && right.toString() === info.rightUri.toString() ? info : undefined,
    openAdjacentDiff: async (delta, options) => { calls.push(['adjacent', delta, plain(options)]); return next; },
  });
  await navigator.navigate(1);
  assert.deepEqual(calls, [['navigate', 1]]);
  assert.equal(await navigator.openAdjacentCustomDiff('log', info, -1), true);
  assert.deepEqual(calls.slice(1), [['adjacent', -1, { edge: 'last' }]]);
  assert.equal(await navigator.openAdjacentCustomDiff('log', next, 1), false);
  assert.equal(calls.length, 2);
});

test('EOF empty anchors keep explicit hunk selection when the editor clamps its cursor', () => {
  const changes = computeDiffChanges('a\nx\nc\nd', 'a\ny\nc\nd\ne');
  assert.equal(changes.length, 2);
  assert.equal(changeAtLine(changes, 3, true), -1);
  assert.equal(adjacentChangeIndex(changes, 1, 3, true, 1), 2);
  assert.equal(adjacentChangeIndex(changes, 1, 3, true, -1), 0);
  assert.equal(adjacentChangeIndex(changes, -1, 2, false, 1), 1);
  assert.equal(adjacentChangeIndex(changes, -1, 2, false, -1), 0);
});

test('edge positioning is consumed once; hidden restoration and edits preserve the current location', async t => {
  const h = harness(); t.after(() => h.service.dispose());
  const request = { ...h.request('file.py', { root: '/repo', run: async () => 'old' }), edge: 'last' };
  await h.service.open(request);
  const panel = h.panels[0];
  await panel.send({ type: 'ready' });
  const content = () => panel.posted.filter(msg => msg.type === 'content').at(-1);
  assert.equal(content().edge, 'last');
  panel.hide(); panel.reveal();
  await panel.send({ type: 'ready' });
  assert.equal(content().edge, undefined);
  const count = panel.posted.filter(msg => msg.type === 'content').length;
  request.info.rightUri.text = 'unsaved';
  h.changes[0]({ document: { uri: request.info.rightUri }, contentChanges: [{ text: 'a' }] });
  h.changes[0]({ document: { uri: request.info.rightUri }, contentChanges: [{ text: 'b' }] });
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.equal(content().modified, 'unsaved');
  assert.equal(content().edge, undefined);
  assert.equal(panel.posted.filter(msg => msg.type === 'content').length, count + 1);
  h.changes[0]({ document: { uri: request.info.rightUri }, contentChanges: [] });
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.equal(panel.posted.filter(msg => msg.type === 'content').length, count + 1);
  panel.hide(); request.info.rightUri.text = 'hidden edit';
  h.changes[0]({ document: { uri: request.info.rightUri }, contentChanges: [{ text: 'c' }] });
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.equal(content().modified, 'unsaved');
  panel.reveal(); await panel.send({ type: 'ready' });
  assert.equal(content().modified, 'hidden edit');
  assert.equal(content().edge, undefined);
});

test('ready messages do not duplicate active reads and obsolete reads receive cancellation', async t => {
  const h = harness(); t.after(() => h.service.dispose());
  let release; let reads = 0; let signal;
  const opening = h.service.open(h.request('slow.py', { root: '/repo', run: (args, input, options) => {
    reads++; signal = options.signal;
    return new Promise(resolve => { release = resolve; });
  } }));
  await h.panels[0].send({ type: 'ready' });
  assert.equal(reads, 1);
  await h.service.open(h.request('fast.py', { root: '/repo', run: async () => 'fast' }));
  assert.equal(signal.aborted, true);
  release('slow'); await opening;
  assert.equal(h.panels[0].posted.filter(msg => msg.type === 'content').at(-1).filePath, 'fast.py');
});

test('repeated boundary navigation is serialized and stale notices cannot target another page request', async t => {
  const h = harness(); t.after(() => h.service.dispose());
  await h.service.open(h.request('a.py', { root: '/repo', run: async () => 'old' }));
  const panel = h.panels[0]; await panel.send({ type: 'ready' });
  let release; let calls = 0;
  h.navigator.openAdjacentCustomDiff = () => { calls++; return new Promise(resolve => { release = resolve; }); };
  await panel.send({ type: 'adjacent', id: 0, delta: 1 });
  await panel.send({ type: 'adjacent', id: 0, delta: 1 });
  assert.equal(calls, 1);
  await h.service.open(h.request('b.py', { root: '/repo', run: async () => 'new' }));
  release(false); await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(!panel.posted.some(msg => msg.type === 'notice'));
  assert.equal(h.service.isActive('log'), true);
  assert.equal(h.service.isActive('commit'), false);
  h.service.navigate(1);
  assert.equal(panel.posted.at(-1).id, 0);
});

test('snapshot provider decodes spaces, Unicode, hashes and literal percent escapes exactly once', async t => {
  const { GitContentProvider, decodeSnapshotPath, buildSnapshotUri } = loadSource('src/provider/gitContentProvider.ts', { Uri: { from: value => value } });
  const provider = new GitContentProvider(); t.after(() => provider.dispose());
  const calls = [];
  provider.bind({ root: '/repo', run: async args => { calls.push(args); return 'text'; } });
  const file = '目录/空 格%20#?.py';
  const uri = buildSnapshotUri(file, 'a'.repeat(40));
  assert.equal(decodeSnapshotPath(uri), file);
  assert.equal(await provider.provideTextDocumentContent(uri), 'text');
  assert.equal(calls[0][1], `${'a'.repeat(40)}:${file}`);
  assert.equal(decodeSnapshotPath({ path: '/raw%.py' }), 'raw%.py');
});

test('native file navigation passes native mode instead of reopening the default custom page', async t => {
  const h = harness(); t.after(() => h.service.dispose());
  const { DiffNavigator } = loadSource('src/provider/diffNavigator.ts', h.vscode);
  const navigator = new DiffNavigator(); t.after(() => navigator.dispose());
  const info = h.request('a.py', {}).info;
  info.leftUri.text = info.rightUri.text = '';
  h.vscode.window.tabGroups.activeTabGroup = { activeTab: { input: { original: info.leftUri, modified: info.rightUri } } };
  const calls = [];
  navigator.registerSource({ id: 'log', getCurrentDiff: () => info, syncFromTab: () => info,
    openAdjacentDiff: async (delta, options) => { calls.push([delta, plain(options)]); return undefined; },
  });
  await navigator.navigate(-1);
  assert.deepEqual(calls, [[-1, { edge: 'last', native: true }]]);
});

test('source navigation clamps line numbers and configuration uses the file and language scope', async t => {
  const h = harness(); t.after(() => h.service.dispose());
  await h.service.open(h.request('nested/file.py', { root: '/repo', run: async () => 'old' }));
  const panel = h.panels[0]; await panel.send({ type: 'ready' });
  const scope = h.scopes.find(([section, scope]) => section === 'editor' && scope)?.[1];
  assert.equal(scope.uri.path, '/repo/nested/file.py');
  assert.equal(scope.languageId, 'python');
  await panel.send({ type: 'source', id: 0, side: 'modified', line: 999 });
  assert.deepEqual(plain(h.commands.at(-1)[2].selection.args), [2, 0, 2, 0]);
  h.config.fontSize = 21;
  h.settingsChanges[0]({ affectsConfiguration: () => true });
  panel.hide(); panel.reveal(); await panel.send({ type: 'ready' });
  assert.equal(panel.posted.filter(msg => msg.type === 'content').at(-1).settings.fontSize, 21);
});

test('boundary requests during a no-op document refresh receive a reply so navigation cannot remain locked', async t => {
  const h = harness(); t.after(() => h.service.dispose());
  const request = h.request('file.py', { root: '/repo', run: async () => 'old' });
  await h.service.open(request);
  const panel = h.panels[0]; await panel.send({ type: 'ready' });
  h.changes[0]({ document: { uri: request.info.rightUri }, contentChanges: [{ text: '' }] });
  await panel.send({ type: 'adjacent', id: 0, delta: 1 });
  assert.equal(panel.posted.at(-1).type, 'notice');
  assert.match(panel.posted.at(-1).message, /刷新/);
  let calls = 0; h.navigator.openAdjacentCustomDiff = async () => { calls++; return true; };
  await new Promise(resolve => setTimeout(resolve, 180));
  await panel.send({ type: 'adjacent', id: 0, delta: 1 });
  assert.equal(calls, 1);
});

test('native hunk reads superseded by a newer open do not navigate to another file', async t => {
  const h = harness(); t.after(() => h.service.dispose());
  const { DiffNavigator, beginDiffOpen } = loadSource('src/provider/diffNavigator.ts', h.vscode);
  const navigator = new DiffNavigator(); t.after(() => navigator.dispose());
  const info = h.request('a.py', {}).info;
  h.vscode.window.tabGroups.activeTabGroup = { activeTab: { input: { original: info.leftUri, modified: info.rightUri } } };
  const releases = [];
  h.vscode.workspace.openTextDocument = () => new Promise(resolve => releases.push(resolve));
  let calls = 0;
  navigator.registerSource({ id: 'log', getCurrentDiff: () => info, syncFromTab: () => info,
    openAdjacentDiff: async () => { calls++; },
  });
  const navigating = navigator.navigate(1);
  beginDiffOpen();
  for (const release of releases) release({ getText: () => 'same' });
  await navigating;
  assert.equal(calls, 0);
});

test('custom navigation rejects another repository even when clones share identical snapshot URIs', async t => {
  const h = harness(); t.after(() => h.service.dispose());
  const { DiffNavigator } = loadSource('src/provider/diffNavigator.ts', h.vscode);
  const navigator = new DiffNavigator(); t.after(() => navigator.dispose());
  const info = h.request('a.py', {}).info;
  let synced = 0; let opened = 0;
  navigator.registerSource({ id: 'log', getRepositoryRoot: () => '/clone-b', getCurrentDiff: () => info,
    syncFromTab: () => { synced++; return info; },
    openAdjacentDiff: async () => { opened++; return { ...info, custom: true }; },
  });
  assert.equal(await navigator.openAdjacentCustomDiff('log', info, 1, '/clone-a'), false);
  assert.equal(synced, 0); assert.equal(opened, 0);
  assert.equal(await navigator.openAdjacentCustomDiff('log', info, 1, '/clone-b'), true);
  assert.equal(synced, 1); assert.equal(opened, 1);
});
