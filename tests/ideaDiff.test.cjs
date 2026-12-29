const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { loadSource } = require('./helpers.cjs');

const plain = value => JSON.parse(JSON.stringify(value));
const { computeDiffChanges, computeInlineDiffs, splitLines } = loadSource('src/git/diffHunks.ts', {});
const { adjacentChangeIndex, changeAtLine, countDiffStats, diffChangeKind, mapDiffLine, visibleDiffChanges } = loadSource('src/webview/diffLayout.ts', {});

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

function harness(hooks = {}) {
  const panels = [];
  const commands = [];
  const changes = [];
  const settingsChanges = [];
  const themeChanges = [];
  const scopes = [];
  const config = {};
  const disposable = { dispose() {} };
  const textDocuments = [];
  const appliedEdits = [];
  const savedDocs = [];
  const uri = (scheme, path, query = '') => ({ scheme, path, query, toString: () => `${scheme}:${path}?${query}` });
  const findDocument = value => textDocuments.find(doc => doc.uri.toString() === value.toString());
  const openDocument = value => {
    const existing = findDocument(value);
    if (existing) return existing;
    const doc = {
      uri: value,
      isDirty: false,
      get text() { return value.text ?? ''; },
      set text(next) { value.text = next; },
      get lineCount() { return Math.max(3, (value.text ?? '').split('\n').length); },
      getText() { return value.text ?? ''; },
      positionAt(offset) { return { offset }; },
      save: async () => { savedDocs.push(value); doc.isDirty = false; return true; },
    };
    if (value.scheme === 'file') textDocuments.push(doc);
    return doc;
  };
  class WorkspaceEdit {
    constructor() { this.replaces = []; }
    replace(target, range, text) { this.replaces.push({ uri: target, range, text }); }
  }
  const vscode = {
    Uri: { joinPath: (base, ...parts) => `${base}/${parts.join('/')}`, file: file => uri('file', file) },
    Range: class { constructor(...args) { this.args = args; } },
    WorkspaceEdit,
    ViewColumn: { Active: -1 },
    ProgressLocation: { Notification: 15 },
    workspace: {
      get textDocuments() { return textDocuments; },
      getConfiguration: (section, scope) => { scopes.push([section, scope]); return { get: (name, fallback) => config[name] ?? fallback }; },
      onDidChangeConfiguration: fn => { settingsChanges.push(fn); return disposable; },
      onDidChangeTextDocument: fn => { changes.push(fn); return disposable; },
      openTextDocument: async value => openDocument(value),
      applyEdit: async edit => {
        appliedEdits.push(edit);
        for (const { uri: target, text } of edit.replaces) {
          const doc = findDocument(target);
          if (doc) {
            doc.text = text;
            doc.isDirty = true;
          }
        }
        return true;
      },
      fs: {
        stat: async () => ({ size: 1 }),
        // 主题文件夹具：贡献的 Test Dark 主题只有一个 comment 规则
        readFile: async () => new TextEncoder().encode(JSON.stringify({
          tokenColors: [{ scope: 'comment', settings: { foreground: '#6A9955' } }],
        })),
      },
    },
    extensions: {
      all: [{ extensionUri: '/themes-ext', packageJSON: { contributes: { themes: [{ id: 'Test Dark', label: 'Test Dark', path: './themes/test.json' }] } } }],
    },
    commands: { executeCommand: async (...args) => commands.push(args) },
    window: {
      tabGroups: { all: [] },
      visibleTextEditors: [],
      onDidChangeActiveColorTheme: fn => { themeChanges.push(fn); return disposable; },
      showTextDocument: async (...args) => commands.push(['source', ...args]),
      showInputBox: async () => undefined,
      withProgress: async (_options, task) => task(),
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
  const service = new IdeaDiffPanel('/extension', navigator, { appendLine() {} }, undefined, undefined, hooks.onCommitSelectionChanged);
  const request = (file, git, rightText = 'new') => ({
    info: { leftUri: uri('git-jetlog', `/${encodeURIComponent(file)}`, `sha=${'a'.repeat(40)}`), rightUri: { ...uri('file', `/${file}`), text: rightText }, filePath: file, index: 0, total: 2 },
    source: 'log', title: file, token: 0, git,
  });
  return { panels, commands, config, vscode, service, request, uri, changes, navigator, settingsChanges, scopes, themeChanges, textDocuments, appliedEdits, savedDocs };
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

test('paths missing from a revision render as an empty side instead of failing the whole page', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'jetlog-idea-missing-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { GitCliService } = loadSource('src/git/gitService.ts', {});
  const git = new GitCliService(root);
  await git.run(['init', '-b', 'main']);
  await git.run(['config', 'user.name', 'Test']);
  await git.run(['config', 'user.email', 'test@example.com']);
  await fs.mkdir(path.join(root, 'models'));
  await fs.writeFile(path.join(root, 'models/keep.py'), 'keep\n');
  await git.run(['add', '.']);
  await git.run(['commit', '-m', 'base']);
  const base = (await git.run(['rev-parse', 'HEAD'])).trim();
  await fs.writeFile(path.join(root, 'models/open_id_user.py'), 'added\n');
  await git.run(['add', '.']);
  await git.run(['commit', '-m', 'add']);
  const added = (await git.run(['rev-parse', 'HEAD'])).trim();
  await git.run(['rm', 'models/keep.py']);
  await git.run(['commit', '-m', 'delete']);
  const deleted = (await git.run(['rev-parse', 'HEAD'])).trim();

  const h = harness(); t.after(() => h.service.dispose());
  const snapshot = (file, sha) => h.uri('git-jetlog', `/${file}`, `sha=${sha}`);
  const open = async (file, leftUri, rightUri) => {
    await h.service.open({ info: { leftUri, rightUri, filePath: file, index: 0, total: 1 }, source: 'log', title: file, token: 0, git });
    await h.panels[0].send({ type: 'ready' });
    return h.panels[0].posted.filter(msg => msg.type === 'content').at(-1);
  };
  const notices = () => h.panels[0].posted.filter(msg => msg.type === 'notice');

  // 新增文件：父提交里没有这个路径，左侧按空内容渲染成整文件新增
  const addedContent = await open('models/open_id_user.py', snapshot('models/open_id_user.py', base), snapshot('models/open_id_user.py', added));
  assert.equal(addedContent.original, '');
  assert.equal(addedContent.modified, 'added\n');
  assert.equal(notices().length, 0);

  // 删除文件：目标提交里没有这个路径，右侧按空内容渲染成整文件删除
  const deletedContent = await open('models/keep.py', snapshot('models/keep.py', added), snapshot('models/keep.py', deleted));
  assert.equal(deletedContent.original, 'keep\n');
  assert.equal(deletedContent.modified, '');
  assert.equal(notices().length, 0);

  // 工作区里已不存在的文件：右侧同样按空内容处理
  h.vscode.workspace.fs.stat = async () => { const error = new Error('File not found'); error.code = 'FileNotFound'; throw error; };
  const removed = await open('models/open_id_user.py', snapshot('models/open_id_user.py', added), h.uri('file', '/models/open_id_user.py'));
  assert.equal(removed.original, 'added\n');
  assert.equal(removed.modified, '');
  assert.equal(notices().length, 0);

  // 提交本身失效时不能当成空内容，仍要提示读取失败
  const contentCount = h.panels[0].posted.filter(msg => msg.type === 'content').length;
  await open('models/keep.py', snapshot('models/keep.py', 'd'.repeat(40)), snapshot('models/keep.py', base));
  assert.match(notices().at(-1).message, /does not exist in|exists on disk, but not in/);
  assert.equal(h.panels[0].posted.filter(msg => msg.type === 'content').length, contentCount);

  // 原生对比的快照提供方保持同样的语义
  const { GitContentProvider } = loadSource('src/provider/gitContentProvider.ts', { Uri: { from: value => value } });
  const provider = new GitContentProvider(); t.after(() => provider.dispose());
  provider.bind(git);
  assert.equal(await provider.provideTextDocumentContent({ path: '/models/open_id_user.py', query: `sha=${base}` }), '');
  assert.equal(await provider.provideTextDocumentContent({ path: '/models/keep.py', query: `sha=${deleted}` }), '');
  assert.match(await provider.provideTextDocumentContent({ path: '/models/keep.py', query: `sha=${'d'.repeat(40)}` }), /无法读取/);
});

test('oversized or binary previews show a recoverable error after readiness instead of a fake text diff', async t => {
  const h = harness(); t.after(() => h.service.dispose());
  await h.service.open(h.request('big.py', { root: '/repo', run: async () => '' }, 'a'.repeat(1500001)));
  await h.panels[0].send({ type: 'ready' });
  // 主题规则消息与请求无关，按类型取最后一条通知
  const lastNotice = () => h.panels[0].posted.filter(msg => msg.type === 'notice').at(-1);
  assert.match(lastNotice().message, /1.5 MB/);
  assert.ok(!h.panels[0].posted.some(msg => msg.type === 'content'));
  await h.service.open(h.request('binary.py', { root: '/repo', run: async () => '' }, '\0binary'));
  assert.match(lastNotice().message, /二进制/);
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

test('VS Code theme JSONC parsing tolerates comments, trailing commas and comment-like strings', () => {
  const { parseThemeFile } = loadSource('src/theme/monacoTheme.ts', {});
  const parsed = parseThemeFile(`{
    // 行注释
    "name": "http://not-a-comment /* 也不是 */",
    "colors": { "editor.background": "#1e1e1e", },
    /* 块
       注释 */
    "tokenColors": [ { "scope": "comment", "settings": { "foreground": "#6A9955" } }, ],
  }`);
  assert.equal(parsed.name, 'http://not-a-comment /* 也不是 */');
  assert.equal(parsed.colors['editor.background'], '#1e1e1e');
  assert.equal(parsed.tokenColors.length, 1);
  assert.equal(parseThemeFile('{ broken'), undefined);
  assert.equal(parseThemeFile('[]'), undefined);
});

test('theme include merging keeps base rules first and lets the including theme override colors', () => {
  const { mergeThemeFile } = loadSource('src/theme/monacoTheme.ts', {});
  const base = { colors: { 'editor.background': '#000000', 'editor.foreground': '#ffffff' },
    tokenColors: [{ scope: 'comment', settings: { foreground: '#111111' } }] };
  const override = { colors: { 'editor.background': '#1e1e1e' },
    tokenColors: [{ scope: 'comment', settings: { foreground: '#222222' } }] };
  const merged = mergeThemeFile(base, override);
  assert.equal(merged.colors['editor.background'], '#1e1e1e');
  assert.equal(merged.colors['editor.foreground'], '#ffffff');
  assert.deepEqual(plain(merged.tokenColors.map(rule => rule.settings.foreground)), ['#111111', '#222222']);
});

test('Monaco token rules map TextMate scopes by specificity with later rules winning ties', () => {
  const { monacoTokenRules } = loadSource('src/theme/monacoTheme.ts', {});
  const byToken = Object.fromEntries(plain(monacoTokenRules([
    { scope: 'comment', settings: { foreground: '#608B4E' } },
    { scope: 'constant.numeric', settings: { foreground: '#B5CEA8' } },
    { scope: 'entity.name.type', settings: { foreground: '#4EC9B0' } },
    { scope: 'keyword', settings: { foreground: '#569CD6' } },
    { scope: 'keyword.control', settings: { foreground: '#C586C0' } },
    { scope: 'variable', settings: { foreground: '#9CDCFE' } },
    { scope: 'entity.name.function', settings: { foreground: '#DCDCAA' } },
    { scope: 'punctuation', settings: { foreground: '#D4D4D4' } },
    { scope: 'string', settings: { foreground: '#CE9178' } },
    { scope: 'string', settings: { foreground: '#AAAAAA' } },
    { scope: 'constant.character.escape', settings: { foreground: '#D7BA7D' } },
  ])).map(rule => [rule.token, rule]));
  assert.equal(byToken.comment.foreground, '608B4E');
  assert.equal(byToken.number.foreground, 'B5CEA8');
  assert.equal(byToken.type.foreground, '4EC9B0');
  // type.identifier 走 entity.name.type，与 type 同色：省略，Monaco 按前缀回退到 type
  assert.equal(byToken['type.identifier'], undefined);
  assert.equal(byToken.keyword.foreground, '569CD6');
  // 更具体的 keyword.control 压过宽泛的 keyword
  assert.equal(byToken['keyword.control'].foreground, 'C586C0');
  assert.equal(byToken.identifier.foreground, '9CDCFE');
  assert.equal(byToken.function.foreground, 'DCDCAA');
  assert.equal(byToken.delimiter.foreground, 'D4D4D4');
  // 同 scope 后定义的规则整体覆盖前者
  assert.equal(byToken.string.foreground, 'AAAAAA');
  // string.escape 命中 constant.character.escape，与 string 不同色，单独下发
  assert.equal(byToken['string.escape'].foreground, 'D7BA7D');
});

test('Monaco token rules keep font styles, comma-separated scopes and array scopes', () => {
  const { monacoTokenRules } = loadSource('src/theme/monacoTheme.ts', {});
  const byToken = Object.fromEntries(plain(monacoTokenRules([
    { scope: 'comment, punctuation.definition.comment', settings: { foreground: '#608B4E', fontStyle: 'italic' } },
    { scope: ['keyword', 'storage'], settings: { foreground: '#569CD6', fontStyle: 'bold' } },
    { scope: 'string', settings: { foreground: '#CE9178', fontStyle: 'normal' } },
  ])).map(rule => [rule.token, rule]));
  assert.equal(byToken.comment.foreground, '608B4E');
  assert.equal(byToken.comment.fontStyle, 'italic');
  assert.equal(byToken.keyword.foreground, '569CD6');
  assert.equal(byToken.keyword.fontStyle, 'bold');
  // normal / none 等同于无样式，不下发
  assert.equal(byToken.string.fontStyle, undefined);
});

test('theme colors normalize to Monaco hex without the hash', () => {
  const { normalizeColor } = loadSource('src/theme/monacoTheme.ts', {});
  assert.equal(normalizeColor('#abc'), 'AABBCC');
  assert.equal(normalizeColor('#1e1e1e'), '1E1E1E');
  assert.equal(normalizeColor('#1E1E1E80'), '1E1E1E80');
  assert.equal(normalizeColor('rgb(30, 30, 30)'), '1E1E1E');
  assert.equal(normalizeColor('rgba(255, 0, 0, 0.5)'), 'FF000080');
  assert.equal(normalizeColor('red'), undefined);
  assert.equal(normalizeColor('#12345'), undefined);
  assert.equal(normalizeColor(undefined), undefined);
});

test('theme without usable token colors yields no Monaco rules', () => {
  const { monacoTokenRules } = loadSource('src/theme/monacoTheme.ts', {});
  assert.deepEqual(plain(monacoTokenRules([])), []);
  // 只有背景色的规则会整段染色盖住差异高亮，忽略
  assert.deepEqual(plain(monacoTokenRules([{ scope: 'comment', settings: { background: '#ff0000' } }])), []);
  assert.deepEqual(plain(monacoTokenRules([{ settings: { foreground: '#ff0000' } }])), []);
});

test('theme rules reach ready pages from the contributed VS Code theme and refresh on theme change', async t => {
  const h = harness(); t.after(() => h.service.dispose());
  h.config.colorTheme = 'Test Dark';
  await h.service.open(h.request('a.py', { root: '/repo', run: async () => 'text' }));
  await h.panels[0].send({ type: 'ready' });
  const themes = () => h.panels[0].posted.filter(msg => msg.type === 'theme');
  assert.deepEqual(plain(themes().at(-1).rules), [{ token: 'comment', foreground: '6A9955' }]);
  // 切换主题后订阅回调要重新读取主题文件并再次下发
  h.themeChanges[0]();
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(themes().length, 2);
  assert.deepEqual(plain(themes().at(-1).rules), [{ token: 'comment', foreground: '6A9955' }]);
});

test('inline word-level diffs highlight changed tokens inside modified hunks and skip pure insert/delete', () => {
  const left = [
    'from typing import Annotated',
    'keep = 1',
    'removed_only()',
  ].join('\n');
  const right = [
    'from fastapi import APIRouter',
    'keep = 1',
  ].join('\n');
  const changes = computeDiffChanges(left, right);
  assert.equal(changes.length, 2);
  assert.equal(diffChangeKind(changes[0]), 'changed');
  assert.equal(diffChangeKind(changes[1]), 'deleted');
  assert.deepEqual(plain(countDiffStats(changes)), { added: 1, deleted: 2 });

  const inline = plain(computeInlineDiffs(left, right, changes));
  assert.equal(inline.length, 1);
  assert.equal(inline[0].changeIndex, 0);
  const leftLine = splitLines(left)[0];
  const rightLine = splitLines(right)[0];
  assert.deepEqual(
    inline[0].original.map(span => leftLine.slice(span.startColumn, span.endColumn)),
    ['typing', 'Annotated'],
  );
  assert.deepEqual(
    inline[0].modified.map(span => rightLine.slice(span.startColumn, span.endColumn)),
    ['fastapi', 'APIRouter'],
  );
});

test('inline word-level diffs respect ignoreWhitespace and bound oversized modified hunks', () => {
  const left = '  foo(a, b)';
  const right = '    foo(a,   c)';
  const changes = computeDiffChanges(left, right);
  const inline = plain(computeInlineDiffs(left, right, changes, true));
  assert.equal(inline.length, 1);
  assert.deepEqual(inline[0].original.map(span => left.slice(span.startColumn, span.endColumn)), ['b']);
  assert.deepEqual(inline[0].modified.map(span => right.slice(span.startColumn, span.endColumn)), ['c']);

  // 同一行相邻变更词仅隔空白时合并为连续片段，避免碎片化高亮
  const phraseLeft = 'return old result';
  const phraseRight = 'return new value';
  const phraseInline = plain(computeInlineDiffs(phraseLeft, phraseRight, computeDiffChanges(phraseLeft, phraseRight)));
  assert.deepEqual(
    phraseInline[0].original.map(span => phraseLeft.slice(span.startColumn, span.endColumn)),
    ['old result'],
  );
  assert.deepEqual(
    phraseInline[0].modified.map(span => phraseRight.slice(span.startColumn, span.endColumn)),
    ['new value'],
  );

  // 超大修改块跳过行内计算，保证大文件流畅
  const hugeLeft = Array.from({ length: 60 }, (_, i) => `old_${i}`).join('\n');
  const hugeRight = Array.from({ length: 60 }, (_, i) => `new_${i}`).join('\n');
  const hugeChanges = computeDiffChanges(hugeLeft, hugeRight);
  assert.deepEqual(plain(computeInlineDiffs(hugeLeft, hugeRight, hugeChanges)), []);
});

test('F4 jumpToSource opens the actual workspace file from historical commit diffs and falls back when deleted', async t => {
  const h = harness(); t.after(() => h.service.dispose());
  const uri = (scheme, filePath, query = '') => ({ scheme, path: filePath, query, toString: () => `${scheme}:${filePath}?${query}` });
  const commitDiff = {
    info: {
      leftUri: uri('git-jetlog', '/app/demo.py', `sha=${'a'.repeat(40)}`),
      rightUri: uri('git-jetlog', '/app/demo.py', `sha=${'b'.repeat(40)}`),
      filePath: 'app/demo.py',
      index: 0,
      total: 1,
    },
    source: 'log',
    title: 'demo.py',
    token: 0,
    git: { root: '/repo', run: async () => 'line1\nline2\nline3' },
  };
  await h.service.open(commitDiff);
  const panel = h.panels[0];
  await panel.send({ type: 'ready' });

  // 触发 F4 命令会向已就绪的 IDEA Diff Webview 发送 jumpToSource
  h.service.jumpToSource();
  assert.deepEqual(plain(panel.posted.at(-1)), { type: 'jumpToSource', id: 0 });

  // 工作区文件存在时，即使两端都是 git-jetlog 快照也应直接打开工作区实际文件
  await panel.send({ type: 'source', id: 0, side: 'original', line: 1 });
  assert.equal(h.commands.at(-1)[0], 'source');
  assert.equal(h.commands.at(-1)[1].uri.scheme, 'file');
  assert.equal(h.commands.at(-1)[1].uri.path, '/repo/app/demo.py');
  assert.deepEqual(plain(h.commands.at(-1)[2].selection.args), [1, 0, 1, 0]);

  // 工作区文件已删除时，优雅回退到对应的历史快照
  h.vscode.workspace.fs.stat = async () => { throw Object.assign(new Error('ENOENT'), { code: 'FileNotFound' }); };
  await panel.send({ type: 'source', id: 0, side: 'modified', line: 2 });
  assert.equal(h.commands.at(-1)[1].uri.scheme, 'git-jetlog');
  assert.equal(h.commands.at(-1)[1].uri.query, `sha=${'b'.repeat(40)}`);

  // DiffNavigator.jumpToSource：IDEA Diff 激活时委托给 customHost；原生 Diff 激活时同样跳转工作区文件
  const { DiffNavigator } = loadSource('src/provider/diffNavigator.ts', h.vscode);
  const navigator = new DiffNavigator(); t.after(() => navigator.dispose());
  let customJumps = 0;
  navigator.bindCustomHost({
    isActive: () => true,
    navigate() {},
    reveal: () => true,
    jumpToSource: () => { customJumps++; },
  });
  await navigator.jumpToSource();
  assert.equal(customJumps, 1);

  h.vscode.workspace.fs.stat = async () => ({ size: 1 });
  navigator.bindCustomHost({ isActive: () => false, navigate() {}, reveal: () => false });
  navigator.registerSource({
    id: 'log',
    getRepositoryRoot: () => '/repo',
    getCurrentDiff: () => commitDiff.info,
    syncFromTab: () => commitDiff.info,
    openAdjacentDiff: async () => undefined,
  });
  h.vscode.window.tabGroups.activeTabGroup = {
    activeTab: { input: { original: commitDiff.info.leftUri, modified: commitDiff.info.rightUri } },
  };
  h.vscode.window.activeTextEditor = { selection: { active: { line: 1 } }, viewColumn: -1 };
  await navigator.jumpToSource();
  assert.equal(h.commands.at(-1)[1].uri.scheme, 'file');
  assert.equal(h.commands.at(-1)[1].uri.path, '/repo/app/demo.py');
});

test('IDEA Diff forwards Commit-page selection changes and applies whole-file selection sync', async (t) => {
  const updates = [];
  const h = harness({ onCommitSelectionChanged: (update) => updates.push(update) });
  t.after(() => h.service.dispose());

  const original = '0\n1\n2\n3\n4\n';
  const modified = '0\nA\n2\nB\n4\n';
  const changes = computeDiffChanges(original, modified);
  const { buildCommitText } = loadSource('src/webview/commitSelection.ts');
  // 第一块整块保留，第二块整块取消
  const { text, summary } = buildCommitText(original, modified, changes, [null, new Set()]);
  assert.equal(summary.scope, 'block');

  const git = { root: '/repo', run: async () => original };
  const request = h.request('f.txt', git, modified);
  request.source = 'commit';
  request.partialCommit = { filePath: 'f.txt', status: 'M', unversioned: false, selection: { state: 'checked' } };
  await h.service.open(request);
  const panel = h.panels.at(-1);
  await panel.send({ type: 'ready' });
  const content = panel.posted.find((m) => m.type === 'content');
  assert.equal(content.canCommit, true);
  assert.deepEqual(plain(content.commitSelection), { state: 'checked' });

  // 对比页勾选变化 → 转发给 Commit 视图（携带部分提交文本）
  await panel.send({ type: 'selectionChanged', id: 0, state: 'partial', selections: [null, []], summary, text });
  assert.equal(updates.length, 1);
  assert.equal(updates[0].repoRoot, '/repo');
  assert.equal(updates[0].filePath, 'f.txt');
  assert.equal(updates[0].unversioned, false);
  assert.equal(updates[0].state, 'partial');
  assert.equal(updates[0].text, text);
  assert.deepEqual(plain(updates[0].selections), [null, []]);
  assert.deepEqual(plain(updates[0].summary), plain(summary));

  // 缺少部分提交文本的 partial 消息会被忽略，不会污染 Commit 视图
  await panel.send({ type: 'selectionChanged', id: 0, state: 'partial', selections: [null, []], summary });
  assert.equal(updates.length, 1);

  // Commit 视图勾选整个文件：向当前打开的同文件对比页下发同步消息
  h.service.setCommitSelection('/repo', 'f.txt', { state: 'unchecked' });
  const sync = panel.posted.at(-1);
  assert.equal(sync.type, 'commitSelection');
  assert.equal(sync.id, 0);
  assert.equal(sync.state, 'unchecked');

  // 仓库提交完成后关闭旧对比页的勾选控件
  h.service.notifyRepoCommitted('/repo');
  const committed = panel.posted.at(-1);
  assert.equal(committed.type, 'committed');
  assert.equal(committed.id, 0);
  const before = panel.posted.length;
  h.service.setCommitSelection('/repo', 'f.txt', { state: 'checked' });
  assert.equal(panel.posted.length, before);
});

test('IDEA Diff marks working-tree files editable and saves edits back to the workspace document', async t => {
  const h = harness(); t.after(() => h.service.dispose());
  const git = { root: '/repo', run: async () => 'old\n' };
  await h.service.open(h.request('edit.ts', git, 'new\n'));
  const panel = h.panels.at(-1);
  await panel.send({ type: 'ready' });
  const content = panel.posted.filter(msg => msg.type === 'content').at(-1);
  assert.equal(content.editable, true);
  assert.equal(content.rightLabel, 'Working Tree · 可编辑');
  assert.equal(content.leftLabel, `${'a'.repeat(8)} · 只读`);

  // 保存编辑后的内容：应用到工作区文档并写入磁盘，返回 saveResult
  await panel.send({ type: 'save', id: 0, text: 'edited\n' });
  const result = panel.posted.filter(msg => msg.type === 'saveResult').at(-1);
  assert.equal(result.ok, true);
  assert.equal(h.textDocuments.length, 1);
  assert.equal(h.textDocuments[0].getText(), 'edited\n');
  assert.equal(h.textDocuments[0].isDirty, false);
  assert.equal(h.appliedEdits.length, 1);
  assert.equal(h.appliedEdits[0].replaces[0].text, 'edited\n');
  assert.equal(h.savedDocs.length, 1);

  // 保存后的文档变更事件不会把页面回刷成旧文本
  const contentCount = panel.posted.filter(msg => msg.type === 'content').length;
  for (const fn of h.changes) fn({ document: h.textDocuments[0], contentChanges: [{ text: 'edited\n' }] });
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(panel.posted.filter(msg => msg.type === 'content').length, contentCount);

  // 右侧为提交快照时只读，拒绝保存
  await h.service.open({
    info: {
      leftUri: h.uri('git-jetlog', '/edit.ts', `sha=${'a'.repeat(40)}`),
      rightUri: h.uri('git-jetlog', '/edit.ts', `sha=${'b'.repeat(40)}`),
      filePath: 'edit.ts',
      index: 0,
      total: 1,
    },
    source: 'log',
    title: 'edit.ts',
    token: 0,
    git: { root: '/repo2', run: async () => 'v1\nv2\n' },
  });
  const second = h.panels.at(-1);
  await second.send({ type: 'ready' });
  const secondContent = second.posted.filter(msg => msg.type === 'content').at(-1);
  assert.equal(secondContent.editable, false);
  assert.equal(secondContent.rightLabel, `${'b'.repeat(8)} · 只读`);
  await second.send({ type: 'save', id: 0, text: 'hack\n' });
  const rejected = second.posted.filter(msg => msg.type === 'saveResult').at(-1);
  assert.equal(rejected.ok, false);
  assert.match(rejected.message, /仅工作区文件/);
  assert.equal(h.textDocuments[0].getText(), 'edited\n');
});

test('IDEA Diff keeps unsaved right-side drafts across hidden webviews and clears them after save', async t => {
  const h = harness(); t.after(() => h.service.dispose());
  const git = { root: '/repo', run: async () => 'old\n' };
  await h.service.open(h.request('draft.ts', git, 'saved\n'));
  const panel = h.panels[0];
  await panel.send({ type: 'ready' });
  const latestContent = () => panel.posted.filter(msg => msg.type === 'content').at(-1);

  // 右侧编辑草稿只保存在扩展内存，不写入工作区文档
  await panel.send({ type: 'draft', id: 0, text: 'draft\n' });
  assert.equal(h.appliedEdits.length, 0);
  assert.equal(h.textDocuments[0].getText(), 'saved\n');

  // 隐藏（Webview 销毁）后重新显示：恢复草稿并保留已保存基线用于未保存提示
  panel.hide();
  panel.reveal();
  await panel.send({ type: 'ready' });
  assert.equal(latestContent().modified, 'draft\n');
  assert.equal(latestContent().savedModified, 'saved\n');
  assert.equal(latestContent().editable, true);

  // 编辑还原为已保存文本时清除草稿
  await panel.send({ type: 'draft', id: 0, text: 'saved\n' });
  panel.hide();
  panel.reveal();
  await panel.send({ type: 'ready' });
  assert.equal(latestContent().modified, 'saved\n');
  assert.equal(latestContent().savedModified, undefined);

  // 保存草稿后草稿清空，后续隐藏恢复不再带 savedModified
  await panel.send({ type: 'draft', id: 0, text: 'final\n' });
  await panel.send({ type: 'save', id: 0, text: 'final\n' });
  assert.equal(h.textDocuments[0].getText(), 'final\n');
  panel.hide();
  panel.reveal();
  await panel.send({ type: 'ready' });
  assert.equal(latestContent().modified, 'final\n');
  assert.equal(latestContent().savedModified, undefined);
});
