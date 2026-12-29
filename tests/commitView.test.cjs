const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { loadSource } = require('./helpers.cjs');

const { GitCliService } = loadSource('src/git/gitService.ts');

function createMockVscode(rootPath) {
  const diffCalls = [];
  const listeners = { save: [], create: [], delete: [], rename: [], folders: [] };
  const watchers = [];

  class RelativePattern {
    constructor(base, pattern) {
      this.base = base;
      this.pattern = pattern;
    }
  }

  const Uri = {
    file: (fsPath) => ({ scheme: 'file', fsPath, path: fsPath, query: '' }),
    joinPath: (base, ...parts) => ({
      scheme: base.scheme || 'file',
      fsPath: path.join(base.fsPath, ...parts),
      path: path.posix.join(base.path || base.fsPath, ...parts),
      query: '',
    }),
    from: (parts) => ({ scheme: parts.scheme, path: parts.path, query: parts.query || '' }),
  };

  const vscode = {
    Uri,
    RelativePattern,
    ProgressLocation: { Window: 10 },
    workspace: {
      workspaceFolders: [{ uri: Uri.file(rootPath), name: path.basename(rootPath), index: 0 }],
      getConfiguration: () => ({
        get: (_k, def) => def,
      }),
      createFileSystemWatcher: (pattern) => {
        const record = { pattern, change: [], create: [], delete: [], disposed: false };
        watchers.push(record);
        return {
          onDidChange: (fn) => { record.change.push(fn); return { dispose() {} }; },
          onDidCreate: (fn) => { record.create.push(fn); return { dispose() {} }; },
          onDidDelete: (fn) => { record.delete.push(fn); return { dispose() {} }; },
          dispose: () => { record.disposed = true; },
        };
      },
      onDidSaveTextDocument: (fn) => { listeners.save.push(fn); return { dispose() {} }; },
      onDidCreateFiles: (fn) => { listeners.create.push(fn); return { dispose() {} }; },
      onDidDeleteFiles: (fn) => { listeners.delete.push(fn); return { dispose() {} }; },
      onDidRenameFiles: (fn) => { listeners.rename.push(fn); return { dispose() {} }; },
      onDidChangeWorkspaceFolders: (fn) => { listeners.folders.push(fn); return { dispose() {} }; },
      openTextDocument: async (uri) => ({ uri }),
    },
    window: {
      activeTextEditor: undefined,
      showWarningMessage: async () => undefined,
      showInputBox: async () => undefined,
      setStatusBarMessage: () => ({ dispose() {} }),
      showTextDocument: async () => undefined,
      withProgress: async (_opts, task) => task(),
    },
    commands: {
      executeCommand: async (cmd, ...args) => {
        if (cmd === 'vscode.diff') diffCalls.push(args);
      },
    },
  };

  return { vscode, diffCalls, watchers, listeners };
}

function toPlain(value) {
  return JSON.parse(JSON.stringify(value));
}

async function waitFor(predicate, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('Timed out waiting for condition');
}

function createMockWebviewView() {
  const posted = [];
  let messageHandler = null;
  let visibilityHandler = null;
  let disposeHandler = null;

  const view = {
    visible: true,
    badge: undefined,
    webview: {
      options: {},
      html: '',
      cspSource: 'vscode-webview://test',
      asWebviewUri: (uri) => uri.path || uri.fsPath,
      postMessage: async (msg) => {
        posted.push(msg);
        return true;
      },
      onDidReceiveMessage: (fn) => {
        messageHandler = fn;
        return { dispose() {} };
      },
    },
    onDidChangeVisibility: (fn) => {
      visibilityHandler = fn;
      return { dispose() {} };
    },
    onDidDispose: (fn) => {
      disposeHandler = fn;
      return { dispose() {} };
    },
  };

  return {
    view,
    posted,
    send: async (msg) => {
      assert.ok(messageHandler, 'message handler should be registered');
      await messageHandler(msg);
    },
    setVisible: (v) => {
      view.visible = v;
      visibilityHandler?.();
    },
    dispose: () => disposeHandler?.(),
  };
}

test('GitCommitViewProvider loads changes, updates badge, preserves draft across reload, and opens immutable-HEAD diffs', async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'jetlog-commit-view-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = new GitCliService(root);
  await git.run(['init', '-b', 'main']);
  await git.run(['config', 'user.name', 'Test User']);
  await git.run(['config', 'user.email', 'test@example.com']);
  await fs.writeFile(path.join(root, 'a.ts'), 'const x = 1;\n');
  await fs.writeFile(path.join(root, 'del.ts'), 'gone\n');
  await git.run(['add', '.']);
  await git.run(['commit', '-m', 'init commit']);
  const headHash = (await git.run(['rev-parse', 'HEAD'])).trim();

  await fs.writeFile(path.join(root, 'a.ts'), 'const x = 2;\n');
  await fs.rm(path.join(root, 'del.ts'));
  await fs.writeFile(path.join(root, 'untracked.ts'), 'new file\n');

  const { vscode, diffCalls } = createMockVscode(root);
  const { GitContentProvider, EMPTY_TREE_REF } = loadSource('src/provider/gitContentProvider.ts', vscode);
  const { GitCommitViewProvider } = loadSource('src/views/gitCommitView.ts', vscode);

  const mutated = [];
  const contentProvider = new GitContentProvider();
  const output = { appendLine() {} };
  const provider = new GitCommitViewProvider(
    vscode.Uri.file(path.resolve(__dirname, '..')),
    contentProvider,
    output,
    (r) => mutated.push(r),
  );
  t.after(() => provider.dispose());

  const mockView = createMockWebviewView();
  provider.resolveWebviewView(mockView.view);

  await mockView.send({ type: 'ready' });
  const initialState = await waitFor(() => mockView.posted.find((m) => m.type === 'state'));
  assert.ok(initialState);
  assert.equal(initialState.repo.branch, 'main');
  assert.equal(initialState.changes.length, 3);
  assert.equal(initialState.lastCommit.hash, headHash);
  assert.equal(mockView.view.badge.value, 2, 'badge counts tracked changes when present');

  // 同步草稿与取消勾选状态（勾选通过 setFileSelection 修改），切走再切回（模拟 retainContextWhenHidden: false）
  await mockView.send({
    type: 'setFileSelection',
    paths: ['del.ts'],
    included: false,
  });
  await mockView.send({
    type: 'setFileSelection',
    paths: ['untracked.ts'],
    included: true,
  });
  await mockView.send({
    type: 'syncState',
    state: {
      ...initialState.persisted,
      message: 'wip: draft message',
      // 过期的勾选数组不应覆盖已通过 setFileSelection 保存的选择
      uncheckedChanges: [],
      checkedUnversioned: [],
    },
  });

  mockView.posted.length = 0;
  await mockView.send({ type: 'ready' });
  const reloadedState = await waitFor(() => mockView.posted.find((m) => m.type === 'state'));
  assert.equal(reloadedState.persisted.message, 'wip: draft message');
  assert.deepEqual(toPlain(reloadedState.persisted.uncheckedChanges), ['del.ts']);
  assert.deepEqual(toPlain(reloadedState.persisted.checkedUnversioned), ['untracked.ts']);

  // 打开修改文件 Diff：左侧必须是不可变 HEAD SHA，右侧是可编辑工作区 file URI
  await mockView.send({ type: 'openDiff', file: 'a.ts', status: 'M', unversioned: false });
  await waitFor(() => diffCalls.length === 1);
  assert.equal(diffCalls[0][0].scheme, 'git-jetlog');
  assert.equal(diffCalls[0][0].query, `sha=${headHash}`);
  assert.equal(diffCalls[0][1].scheme, 'file');
  assert.equal(diffCalls[0][1].fsPath, path.join(root, 'a.ts'));

  // 打开未跟踪文件 Diff：左侧 EMPTY，右侧工作区 file URI
  await mockView.send({ type: 'openDiff', file: 'untracked.ts', status: '?', unversioned: true });
  await waitFor(() => diffCalls.length === 2);
  assert.equal(diffCalls[1][0].query, `sha=${EMPTY_TREE_REF}`);
  assert.equal(diffCalls[1][1].scheme, 'file');

  // 打开已删除文件 Diff：左侧 HEAD SHA，右侧 EMPTY
  await mockView.send({ type: 'openDiff', file: 'del.ts', status: 'D', unversioned: false });
  await waitFor(() => diffCalls.length === 3);
  assert.equal(diffCalls[2][0].query, `sha=${headHash}`);
  assert.equal(diffCalls[2][1].query, `sha=${EMPTY_TREE_REF}`);

  // 提交 a.ts 和 untracked.ts，通知 onDidMutateRepo，并自动裁剪已提交文件的勾选状态
  mockView.posted.length = 0;
  await mockView.send({
    type: 'commit',
    paths: ['a.ts', 'untracked.ts'],
    message: 'feat: commit from sidebar',
    options: { amend: false, signoff: false, author: '', noVerify: false, push: false },
  });

  const commitRes = await waitFor(() => mockView.posted.find((m) => m.type === 'commitResult'));
  assert.equal(commitRes.ok, true);
  assert.equal(commitRes.clearMessage, true);
  assert.equal(mutated.length, 1);

  const afterCommitState = await waitFor(() => mockView.posted.find((m) => m.type === 'state'));
  assert.deepEqual(toPlain(afterCommitState.changes.map((c) => c.path)), ['del.ts']);
  assert.deepEqual(toPlain(afterCommitState.persisted.checkedUnversioned), []);
  assert.deepEqual(toPlain(afterCommitState.persisted.uncheckedChanges), ['del.ts']);
  assert.equal(afterCommitState.persisted.message, '');
});

test('GitCommitViewProvider + DiffNavigator jumps across hunks and switches files at first/last hunk', async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'jetlog-commit-nav-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = new GitCliService(root);
  await git.run(['init', '-b', 'main']);
  await git.run(['config', 'user.name', 'Test User']);
  await git.run(['config', 'user.email', 'test@example.com']);
  await fs.writeFile(path.join(root, 'a.txt'), 'l0\nl1\nl2\nl3\nl4\nl5\n');
  await fs.writeFile(path.join(root, 'b.txt'), 'b0\nb1\nb2\nb3\n');
  await git.run(['add', '.']);
  await git.run(['commit', '-m', 'init']);

  // a.txt 有 2 处修改（行 1 与行 5），b.txt 有 2 处修改（行 0 与行 3）
  await fs.writeFile(path.join(root, 'a.txt'), 'l0\nL1\nl2\nl3\nl4\nL5\n');
  await fs.writeFile(path.join(root, 'b.txt'), 'B0\nb1\nb2\nB3\n');

  const uriStr = (u) => `${u.scheme}:${u.path}${u.query ? `?${u.query}` : ''}`;
  const makeUri = (scheme, p, query = '') => ({
    scheme,
    fsPath: p,
    path: p,
    query,
    toString() { return uriStr(this); },
  });

  const contexts = [];
  let activeTabInput = undefined;
  let activeEditor = undefined;
  let visibleEditors = [];
  const openTabs = [];
  const closedTabs = [];

  class Position { constructor(line, character) { this.line = line; this.character = character; } }
  class Range { constructor(a, b, c, d) { this.start = typeof a === 'number' ? new Position(a, b) : a; this.end = typeof a === 'number' ? new Position(c, d) : b; } }
  class Selection { constructor(anchor, active) { this.anchor = anchor; this.active = active; } }
  class RelativePattern { constructor(base, pattern) { this.base = base; this.pattern = pattern; } }

  let contentProvider;
  const openDoc = async (uri) => {
    const text = uri.scheme === 'file'
      ? await fs.readFile(uri.fsPath, 'utf8')
      : await contentProvider.provideTextDocumentContent(uri);
    const lines = text.length === 0 ? [] : text.split(/\r?\n/);
    return { uri, lineCount: Math.max(lines.length, 1), getText: () => text };
  };

  const vscode = {
    Position,
    Range,
    Selection,
    RelativePattern,
    TextEditorRevealType: { InCenter: 2 },
    ProgressLocation: { Window: 10 },
    Uri: {
      file: (fsPath) => makeUri('file', fsPath),
      joinPath: (base, ...parts) => makeUri(base.scheme || 'file', path.join(base.fsPath, ...parts)),
      from: (parts) => makeUri(parts.scheme, parts.path, parts.query || ''),
    },
    workspace: {
      workspaceFolders: [{ uri: makeUri('file', root), name: path.basename(root), index: 0 }],
      getConfiguration: () => ({ get: (_k, def) => def }),
      createFileSystemWatcher: () => ({
        onDidChange: () => ({ dispose() {} }),
        onDidCreate: () => ({ dispose() {} }),
        onDidDelete: () => ({ dispose() {} }),
        dispose() {},
      }),
      onDidSaveTextDocument: () => ({ dispose() {} }),
      onDidCreateFiles: () => ({ dispose() {} }),
      onDidDeleteFiles: () => ({ dispose() {} }),
      onDidRenameFiles: () => ({ dispose() {} }),
      onDidChangeWorkspaceFolders: () => ({ dispose() {} }),
      openTextDocument: openDoc,
    },
    window: {
      get activeTextEditor() { return activeEditor; },
      get visibleTextEditors() { return visibleEditors; },
      onDidChangeActiveTextEditor: () => ({ dispose() {} }),
      tabGroups: {
        get activeTabGroup() {
          return activeTabInput ? { activeTab: { input: activeTabInput } } : undefined;
        },
        get all() {
          return [{ tabs: openTabs, activeTab: openTabs.at(-1) }];
        },
        close: async (tabs, preserveFocus) => {
          assert.equal(preserveFocus, true);
          for (const tab of tabs) {
            closedTabs.push(tab.label);
            const idx = openTabs.indexOf(tab);
            if (idx >= 0) openTabs.splice(idx, 1);
          }
          return true;
        },
        onDidChangeTabs: () => ({ dispose() {} }),
        onDidChangeTabGroups: () => ({ dispose() {} }),
      },
      setStatusBarMessage: () => ({ dispose() {} }),
      withProgress: async (_opts, task) => task(),
    },
    commands: {
      executeCommand: async (cmd, ...args) => {
        if (cmd === 'setContext') {
          contexts.push([args[0], args[1]]);
        } else if (cmd === 'vscode.diff') {
          const [leftUri, rightUri, title] = args;
          activeTabInput = { original: leftUri, modified: rightUri };
          const existing = openTabs.find(
            (tab) =>
              tab.input.original.toString() === leftUri.toString() &&
              tab.input.modified.toString() === rightUri.toString(),
          );
          if (!existing) {
            openTabs.push({
              label: title,
              isPinned: false,
              isDirty: false,
              input: { original: leftUri, modified: rightUri },
            });
          }
          const [leftDoc, rightDoc] = await Promise.all([openDoc(leftUri), openDoc(rightUri)]);
          const leftEd = { document: leftDoc, selection: new Selection(new Position(0, 0), new Position(0, 0)), revealRange() {} };
          const rightEd = { document: rightDoc, selection: new Selection(new Position(0, 0), new Position(0, 0)), revealRange() {} };
          visibleEditors = [leftEd, rightEd];
          activeEditor = rightEd;
        }
      },
    },
  };

  const { GitContentProvider } = loadSource('src/provider/gitContentProvider.ts', vscode);
  const { DiffNavigator } = loadSource('src/provider/diffNavigator.ts', vscode);
  const { GitCommitViewProvider } = loadSource('src/views/gitCommitView.ts', vscode);

  contentProvider = new GitContentProvider();
  const navigator = new DiffNavigator();
  t.after(() => navigator.dispose());

  const provider = new GitCommitViewProvider(
    vscode.Uri.file(path.resolve(__dirname, '..')),
    contentProvider,
    { appendLine() {} },
    undefined,
    undefined,
    navigator,
  );
  t.after(() => provider.dispose());

  const mockView = createMockWebviewView();
  provider.resolveWebviewView(mockView.view);
  await mockView.send({ type: 'ready' });
  await waitFor(() => mockView.posted.some((m) => m.type === 'state'));

  // 打开 a.txt：自动定位到第 1 处修改（行 1）并设置 gitJetLog.inDiff = true
  await mockView.send({ type: 'openDiff', file: 'a.txt', status: 'M', unversioned: false });
  await waitFor(() => activeEditor && activeEditor.selection.active.line === 1);
  assert.equal(contexts.at(-1)[0], 'gitJetLog.inDiff');
  assert.equal(contexts.at(-1)[1], true);

  // 下一个修改 → 同文件第 2 处修改（行 5）
  await navigator.navigate(1);
  assert.equal(activeEditor.document.uri.fsPath, path.join(root, 'a.txt'));
  assert.equal(activeEditor.selection.active.line, 5);

  // 已在 a.txt 最后一处修改，再点下一个修改 → 自动跳到 b.txt 的第 1 处修改（行 0），同时自动关闭旧的 a.txt Diff 标签页
  await navigator.navigate(1);
  assert.equal(activeEditor.document.uri.fsPath, path.join(root, 'b.txt'));
  assert.equal(activeEditor.selection.active.line, 0);
  assert.ok(mockView.posted.some((m) => m.type === 'selectFile' && m.file === 'b.txt'));
  assert.equal(openTabs.length, 1);
  assert.match(openTabs[0].label, /^b\.txt /);
  assert.equal(closedTabs.length, 1);
  assert.match(closedTabs[0], /^a\.txt /);

  // 已在 b.txt 第 1 处修改，点上一个修改 → 自动跳回 a.txt 的最后一处修改（行 5），同时关闭 b.txt Diff 标签页
  await navigator.navigate(-1);
  assert.equal(activeEditor.document.uri.fsPath, path.join(root, 'a.txt'));
  assert.equal(activeEditor.selection.active.line, 5);
  assert.equal(openTabs.length, 1);
  assert.match(openTabs[0].label, /^a\.txt /);
  assert.equal(closedTabs.length, 2);
  assert.match(closedTabs[1], /^b\.txt /);
});

test('GitCommitViewProvider persists directory grouping and selection across view instances', async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'jetlog-commit-persist-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = new GitCliService(root);
  await git.run(['init', '-b', 'main']);
  await git.run(['config', 'user.name', 'Test User']);
  await git.run(['config', 'user.email', 'test@example.com']);
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.writeFile(path.join(root, 'src', 'a.ts'), 'const x = 1;\n');
  await fs.writeFile(path.join(root, 'del.ts'), 'gone\n');
  await git.run(['add', '.']);
  await git.run(['commit', '-m', 'init']);

  await fs.writeFile(path.join(root, 'src', 'a.ts'), 'const x = 2;\n');
  await fs.rm(path.join(root, 'del.ts'));
  await fs.writeFile(path.join(root, 'untracked.ts'), 'new file\n');

  const { vscode } = createMockVscode(root);
  const { GitContentProvider } = loadSource('src/provider/gitContentProvider.ts', vscode);
  const { GitCommitViewProvider } = loadSource('src/views/gitCommitView.ts', vscode);

  const store = new Map();
  const memento = {
    get: (key) => store.get(key),
    update: async (key, value) => { store.set(key, value); },
    keys: () => [...store.keys()],
  };
  const output = { appendLine() {} };
  const extensionUri = vscode.Uri.file(path.resolve(__dirname, '..'));

  // 第一个实例：切换按目录分组、取消勾选修改文件、勾选未跟踪文件
  const first = new GitCommitViewProvider(
    extensionUri, new GitContentProvider(), output, undefined, undefined, undefined, undefined, memento,
  );
  const firstView = createMockWebviewView();
  first.resolveWebviewView(firstView.view);
  await firstView.send({ type: 'ready' });
  const firstState = await waitFor(() => firstView.posted.find((m) => m.type === 'state'));
  await firstView.send({ type: 'setFileSelection', paths: ['src/a.ts'], included: false });
  await firstView.send({ type: 'setFileSelection', paths: ['untracked.ts'], included: true });
  await firstView.send({
    type: 'syncState',
    state: {
      ...firstState.persisted,
      groupByDirectory: true,
    },
  });
  const savedGrouping = () => {
    const snapshot = store.get('gitJetLog.commitViewStateByRepo');
    if (!snapshot || typeof snapshot !== 'object') return false;
    return Object.entries(snapshot).some(([key, value]) => path.resolve(key) === root && value?.groupByDirectory === true);
  };
  await waitFor(savedGrouping);
  first.dispose();

  // 模拟重新打开窗口：全新的 provider 实例从 memento 恢复
  const second = new GitCommitViewProvider(
    extensionUri, new GitContentProvider(), output, undefined, undefined, undefined, undefined, memento,
  );
  t.after(() => second.dispose());
  const secondView = createMockWebviewView();
  second.resolveWebviewView(secondView.view);
  await secondView.send({ type: 'ready' });
  const restored = await waitFor(() => secondView.posted.find((m) => m.type === 'state'));
  assert.equal(restored.persisted.groupByDirectory, true);
  assert.deepEqual(toPlain(restored.persisted.uncheckedChanges), ['src/a.ts']);
  assert.deepEqual(toPlain(restored.persisted.checkedUnversioned), ['untracked.ts']);
});

test('GitCommitViewProvider syncs partial block selection with the diff page and commits selected content', async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'jetlog-commit-partial-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = new GitCliService(root);
  await git.run(['init', '-b', 'main']);
  await git.run(['config', 'user.name', 'Test User']);
  await git.run(['config', 'user.email', 'test@example.com']);
  await fs.writeFile(path.join(root, 'a.txt'), 'one\ntwo\nthree\n');
  await fs.writeFile(path.join(root, 'b.txt'), 'b\n');
  await git.run(['add', '.']);
  await git.run(['commit', '-m', 'init']);
  await fs.writeFile(path.join(root, 'a.txt'), 'ONE\ntwo\nTHREE\n');
  await fs.writeFile(path.join(root, 'b.txt'), 'B\n');
  await fs.writeFile(path.join(root, 'new.txt'), 'new\n');

  const { vscode } = createMockVscode(root);
  const { GitContentProvider } = loadSource('src/provider/gitContentProvider.ts', vscode);
  const { GitCommitViewProvider } = loadSource('src/views/gitCommitView.ts', vscode);
  const { computeDiffChanges } = loadSource('src/git/diffHunks.ts');
  const { buildCommitText, serializeCommitSelections } = loadSource('src/webview/commitSelection.ts');

  const openedDiffs = [];
  const diffSync = [];
  const committedRepos = [];
  const ideaDiff = {
    open: async (request) => { openedDiffs.push(request); return true; },
    setCommitSelection: (...args) => diffSync.push(args),
    notifyRepoCommitted: (repo) => committedRepos.push(repo),
  };

  const provider = new GitCommitViewProvider(
    vscode.Uri.file(path.resolve(__dirname, '..')),
    new GitContentProvider(),
    { appendLine() {} },
    undefined,
    undefined,
    undefined,
    ideaDiff,
  );
  t.after(() => provider.dispose());
  const mockView = createMockWebviewView();
  provider.resolveWebviewView(mockView.view);
  await mockView.send({ type: 'ready' });
  const state = await waitFor(() => mockView.posted.find((m) => m.type === 'state'));
  assert.deepEqual(toPlain(state.partial), {});
  assert.deepEqual(toPlain(state.changes.map((c) => c.path)).sort(), ['a.txt', 'b.txt', 'new.txt']);

  // 默认打开 a.txt 的对比页：整文件已勾选
  await mockView.send({ type: 'openDiff', file: 'a.txt', status: 'M', unversioned: false });
  await waitFor(() => openedDiffs.length === 1);
  assert.deepEqual(toPlain(openedDiffs[0].partialCommit.selection), { state: 'checked' });

  // 对比页中只勾选第一个代码块 → 同步为部分勾选，并在 Commit 视图标记文件已选中
  const original = 'one\ntwo\nthree\n';
  const modified = 'ONE\ntwo\nTHREE\n';
  const changes = computeDiffChanges(original, modified);
  const selections = [null, new Set()];
  const { text, summary } = buildCommitText(original, modified, changes, selections);
  mockView.posted.length = 0;
  provider.applyDiffSelection({
    repoRoot: root,
    filePath: 'a.txt',
    unversioned: false,
    state: 'partial',
    selections: serializeCommitSelections(selections),
    summary,
    text,
  });
  const fileSel = await waitFor(() => mockView.posted.find((m) => m.type === 'fileSelection'));
  assert.equal(fileSel.file, 'a.txt');
  assert.equal(fileSel.state, 'partial');
  assert.deepEqual(toPlain(fileSel.summary), toPlain(summary));

  // 再次打开 a.txt 时恢复部分勾选
  await mockView.send({ type: 'openDiff', file: 'a.txt', status: 'M', unversioned: false });
  await waitFor(() => openedDiffs.length === 2);
  assert.deepEqual(toPlain(openedDiffs[1].partialCommit.selection), {
    state: 'partial',
    selections: toPlain(serializeCommitSelections(selections)),
  });

  // Commit 视图取消勾选整个 b.txt：同步到对比页
  await mockView.send({ type: 'setFileSelection', paths: ['b.txt'], included: false });
  const lastSync = diffSync.at(-1);
  assert.equal(path.resolve(lastSync[0]), root);
  assert.equal(lastSync[1], 'b.txt');
  assert.deepEqual(toPlain(lastSync[2]), { state: 'unchecked' });

  // 重新勾选 b.txt 与未跟踪 new.txt，a.txt 使用部分内容提交
  await mockView.send({ type: 'setFileSelection', paths: ['b.txt', 'new.txt'], included: true });
  mockView.posted.length = 0;
  await mockView.send({
    type: 'commit',
    paths: ['a.txt', 'b.txt', 'new.txt'],
    message: 'feat: synced partial commit',
    options: { amend: false, signoff: false, author: '', noVerify: false, push: false },
  });
  const res = await waitFor(() => mockView.posted.find((m) => m.type === 'commitResult'));
  assert.equal(res.ok, true, res.message);
  assert.equal(await git.run(['show', 'HEAD:a.txt']), text);
  assert.equal(await git.run(['show', 'HEAD:b.txt']), 'B\n');
  assert.equal(await git.run(['show', 'HEAD:new.txt']), 'new\n');
  assert.equal(await fs.readFile(path.join(root, 'a.txt'), 'utf8'), modified);
  assert.equal(committedRepos.length, 1);
  assert.equal(path.resolve(committedRepos[0]), root);
  const after = await waitFor(() => mockView.posted.find((m) => m.type === 'state'));
  assert.deepEqual(toPlain(after.partial), {});
});

test('GitCommitViewProvider refreshes automatically when a file is saved or changed on disk', async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'jetlog-commit-auto-refresh-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = new GitCliService(root);
  await git.run(['init', '-b', 'main']);
  await git.run(['config', 'user.name', 'Test User']);
  await git.run(['config', 'user.email', 'test@example.com']);
  await fs.writeFile(path.join(root, 'a.txt'), 'one\n');
  await git.run(['add', '.']);
  await git.run(['commit', '-m', 'init']);

  const { vscode, watchers, listeners } = createMockVscode(root);
  const { GitContentProvider } = loadSource('src/provider/gitContentProvider.ts', vscode);
  const { GitCommitViewProvider } = loadSource('src/views/gitCommitView.ts', vscode);
  const provider = new GitCommitViewProvider(
    vscode.Uri.file(path.resolve(__dirname, '..')),
    new GitContentProvider(),
    { appendLine() {} },
  );
  t.after(() => provider.dispose());
  const mockView = createMockWebviewView();
  provider.resolveWebviewView(mockView.view);
  await mockView.send({ type: 'ready' });
  const initial = await waitFor(() => mockView.posted.find((m) => m.type === 'state'));
  assert.equal(initial.changes.length, 0);

  // 编辑器保存事件（fsPath 在 Windows 为反斜杠，仓库根路径来自 git 为正斜杠）必须触发刷新
  await fs.writeFile(path.join(root, 'a.txt'), 'two\n');
  mockView.posted.length = 0;
  for (const fn of listeners.save) fn({ uri: vscode.Uri.file(path.join(root, 'a.txt')) });
  const afterSave = await waitFor(
    () => mockView.posted.find((m) => m.type === 'state' && m.changes.length === 1),
    4000,
  );
  assert.equal(afterSave.changes[0].path, 'a.txt');
  assert.equal(afterSave.changes[0].status, 'M');

  // 工作区文件 watcher：捕获不经过编辑器保存的外部写入
  const worktreeWatcher = watchers.find((w) => w.pattern?.pattern === '**/*');
  assert.ok(worktreeWatcher, 'worktree watcher should be registered');
  await fs.writeFile(path.join(root, 'b.txt'), 'external\n');
  mockView.posted.length = 0;
  for (const fn of worktreeWatcher.change) fn(vscode.Uri.file(path.join(root, 'b.txt')));
  const afterExternal = await waitFor(
    () => mockView.posted.find((m) => m.type === 'state' && m.changes.length === 2),
    4000,
  );
  assert.deepEqual(toPlain(afterExternal.changes.map((c) => c.path)).sort(), ['a.txt', 'b.txt']);

  // .git 元数据事件由仓库元数据 watcher 处理，工作区 watcher 不应重复触发刷新
  mockView.posted.length = 0;
  for (const fn of worktreeWatcher.change) fn(vscode.Uri.file(path.join(root, '.git', 'index')));
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(mockView.posted.filter((m) => m.type === 'state').length, 0);
});
