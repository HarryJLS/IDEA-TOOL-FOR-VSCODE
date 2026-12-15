const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadSource } = require('./helpers.cjs');

/** 轮询等待异步条件成立；面板页面的初始化由消息事件触发，无法直接拿到 Promise */
async function waitFor(predicate, message) {
  for (let i = 0; i < 500; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(message);
}

/** 让已经排队的异步流程跑完 */
async function flush() {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** 构造一条 git log --format 记录，字段顺序与 src/git/logParser.ts 约定一致 */
function logRow(hash, parents) {
  return [hash, hash.slice(0, 7), parents.join(' '), 'Author', 'author@example.test',
    '2026-12-07T10:00:00+08:00', '', `commit ${hash[0]}`].join('\x1f') + '\x1e';
}

function createGit(root, head) {
  const calls = [];
  return {
    root,
    head,
    calls,
    async run(args) {
      calls.push(args);
      if (args[0] === 'for-each-ref') return `refs/heads/main\x1f${head}\x1f\x1f\x1f*\x1e`;
      // 按分支查看时返回仓库 HEAD；按提交 hash 定位时返回该提交本身
      if (args[0] === 'log') return logRow(args[1] === 'main' ? head : args[1], []);
      if (args[0] === 'diff-tree') return 'M\0a.ts\0';
      throw new Error(`Unexpected git command: ${args.join(' ')}`);
    },
  };
}

/** 模拟底部面板中的 WebviewView：页面不可见时上下文已被回收，投递的消息无人接收 */
function createPanelView() {
  const listeners = { message: [], visibility: [], dispose: [] };
  const messages = [];
  let disposeCalls = 0;
  const view = {
    visible: true,
    webview: {
      cspSource: 'test',
      asWebviewUri: (uri) => uri,
      html: '',
      postMessage: async (message) => {
        if (view.visible) messages.push(message);
        return view.visible;
      },
      onDidReceiveMessage: (fn) => { listeners.message.push(fn); return { dispose() {} }; },
    },
    onDidChangeVisibility: (fn) => { listeners.visibility.push(fn); return { dispose() {} }; },
    onDidDispose: (fn) => { listeners.dispose.push(fn); return { dispose() {} }; },
    /** 模拟页面脚本向扩展端发消息 */
    emit(msg) { for (const fn of [...listeners.message]) fn(msg); },
    /** 模拟用户切到别的标签页再切回 */
    setVisible(visible) {
      view.visible = visible;
      for (const fn of [...listeners.visibility]) fn({ visible });
    },
    /** VS Code 销毁该视图（例如用户把它从面板中隐藏） */
    disposeView() {
      disposeCalls += 1;
      for (const fn of [...listeners.dispose]) fn();
    },
    get disposeCalls() { return disposeCalls; },
  };
  return { view, messages };
}

/**
 * @param resolution 面板标签页被直接点开时的仓库判定结果；省略时视为工作区没有仓库
 * @param resolveRepo 自定义仓库判定函数（可配合 setResolver 在运行中替换）
 */
function harness({ resolution, resolveRepo } = {}) {
  const executed = [];
  const disposable = { dispose() {} };
  const state = new Map();
  const workspaceState = {
    get: (key) => state.get(key),
    update: async (key, value) => { state.set(key, value); },
  };
  let resolver = resolveRepo || (async () => resolution || { kind: 'none' });
  let editorDisposed = false;
  // 编辑器标签页模式的宿主，用于验证两种展示位置不会同时存在
  const editorPanel = {
    visible: true,
    viewColumn: 2,
    webview: {
      cspSource: 'test',
      asWebviewUri: (uri) => uri,
      postMessage: async () => true,
      onDidReceiveMessage: () => disposable,
    },
    onDidChangeViewState: () => disposable,
    onDidDispose: (fn) => { editorPanel.onEditorDispose = fn; return disposable; },
    reveal() {},
    dispose() {
      editorDisposed = true;
      editorPanel.onEditorDispose?.();
    },
  };
  const vscode = {
    workspace: {
      getConfiguration: () => ({
        get: (name, fallback) => (name === 'autoRefresh' || name === 'openInBelowGroup' ? false : fallback),
      }),
    },
    window: {
      createWebviewPanel: () => editorPanel,
      onDidChangeActiveTextEditor: () => disposable,
    },
    commands: {
      executeCommand: async (command, ...args) => {
        executed.push({ command, args });
      },
    },
    ViewColumn: { Active: -1, One: 1, Two: 2 },
    Uri: {
      joinPath: (...parts) => parts.join('/'),
      from: ({ scheme, path, query }) => ({
        scheme, path, query, toString: () => `${scheme}:${path}?${query}`,
      }),
    },
  };

  // 页面逻辑与面板视图提供者必须来自同一个模块实例，才能共享当前页面
  const { GitLogPanelViewProvider, GitLogPanel } = loadSource('src/panel/gitLogPanelView.ts', vscode);
  const provider = new GitLogPanelViewProvider(
    '/extension',
    { appendLine() {} },
    workspaceState,
    async () => resolver(),
  );
  const page = createPanelView();
  const open = () => provider.resolveWebviewView(page.view);

  return {
    GitLogPanelViewProvider, GitLogPanel, provider, page, open, executed, editorPanel, state, workspaceState,
    get editorDisposed() { return editorDisposed; },
    setResolver(fn) { resolver = fn; },
  };
}

test('直接点开面板标签页时自动按当前工作区选择仓库并加载提交', async () => {
  const git = createGit('/repos/alpha', 'a'.repeat(40));
  const h = harness({ resolution: { kind: 'repo', git, repoRoot: git.root } });

  // 用户直接点击底部面板的 Git Log 标签页，此时还没有任何页面逻辑
  h.open();
  assert.match(h.page.view.webview.html, /<body class="in-panel">/, 'panel page must opt into the panel layout');
  assert.match(h.page.view.webview.html, /dist\/webview\/main\.js/);
  assert.deepEqual(git.calls, [], 'resolving the view alone must not read the repository');

  h.page.view.emit({ type: 'ready' });
  await waitFor(() => h.page.messages.some((msg) => msg.type === 'commits'), 'commits were never loaded');

  const init = h.page.messages.find((msg) => msg.type === 'init');
  assert.equal(init.repoName, 'alpha');
  assert.equal(init.currentRef, 'main');
  const commits = h.page.messages.find((msg) => msg.type === 'commits');
  assert.equal(commits.rows.length, 1);
  assert.equal(commits.rows[0].hash, 'a'.repeat(40));
  assert.ok(h.executed.some((cmd) => cmd.command === 'gitJetLog.logPanel.focus'));
  // 展示过的仓库被记住，之后重新点开标签页时可以直接沿用
  assert.equal(h.state.get(h.GitLogPanelViewProvider.lastRepoKey), git.root);
});

test('从 Blame 进入时先切换到标签页，页面就绪后自动定位到目标提交', async () => {
  const head = 'a'.repeat(40);
  const target = 'b'.repeat(40);
  const git = createGit('/repos/alpha', head);
  const h = harness({ resolution: { kind: 'repo', git, repoRoot: git.root } });

  // 面板标签页从未打开过：此时页面还不存在，只能记录定位请求
  await h.provider.show(git, git.root, target, 'code.ts');
  assert.deepEqual(
    h.executed.map((cmd) => cmd.command),
    ['gitJetLog.logPanel.focus'],
  );
  assert.deepEqual(git.calls, [], 'nothing can be loaded before the page exists');

  h.open();
  h.page.view.emit({ type: 'ready' });
  await waitFor(() => h.page.messages.some((msg) => msg.type === 'revealCommit'), 'target commit was never revealed');

  // 定位请求由页面就绪后的第一次加载直接完成，历史按目标提交加载
  const logCalls = git.calls.filter((args) => args[0] === 'log');
  assert.equal(logCalls.length, 1);
  assert.ok(logCalls[0].includes(target));
  const revealed = h.page.messages.find((msg) => msg.type === 'revealCommit');
  assert.equal(revealed.hash, target);
  assert.equal(revealed.file, 'code.ts');
});

test('同一仓库再次定位时复用已加载的历史，不重复读取分支与提交', async () => {
  const head = 'a'.repeat(40);
  const git = createGit('/repos/alpha', head);
  const h = harness({ resolution: { kind: 'repo', git, repoRoot: git.root } });

  await h.provider.show(git, git.root, head);
  h.open();
  h.page.view.emit({ type: 'ready' });
  await waitFor(() => h.page.messages.some((msg) => msg.type === 'revealCommit'), 'first reveal missing');
  const reads = git.calls.length;

  // 第二次定位到同一个提交：页面正在前台运行，应直接定位
  await h.provider.show(git, git.root, head);
  assert.equal(git.calls.length, reads, 'history must be reused without new git calls');
  assert.equal(h.page.messages.filter((msg) => msg.type === 'revealCommit').length, 2);
});

test('切换到别的仓库时结束旧页面的逻辑并展示新仓库，面板标签页本身保留', async () => {
  const alpha = createGit('/repos/alpha', 'a'.repeat(40));
  const beta = createGit('/repos/beta', 'c'.repeat(40));
  const h = harness({ resolution: { kind: 'repo', git: alpha, repoRoot: alpha.root } });

  await h.provider.show(alpha, alpha.root);
  h.open();
  h.page.view.emit({ type: 'ready' });
  await waitFor(() => h.page.messages.some((msg) => msg.type === 'commits'), 'first repository was not loaded');
  const alphaReads = alpha.calls.length;

  // 页面仍在前台运行，不会再发来 ready，因此换仓库必须主动重新初始化
  await h.provider.show(beta, beta.root);
  const inits = h.page.messages.filter((msg) => msg.type === 'init');
  assert.equal(inits.length, 2, 'the running page must be re-initialised for the new repository');
  assert.equal(inits[1].repoName, 'beta');
  assert.equal(h.GitLogPanel.current.repoRoot, beta.root);
  assert.equal(h.page.view.disposeCalls, 0, 'switching repository must keep the panel view mounted');

  // 旧页面逻辑的监听已移除：页面重建后只有新仓库会被读取，且只加载一次
  const betaBranchReads = () => beta.calls.filter((args) => args[0] === 'for-each-ref').length;
  await waitFor(() => betaBranchReads() >= 1, 'new repository was not loaded');
  h.page.view.emit({ type: 'ready' });
  await waitFor(() => betaBranchReads() >= 2, 'rebuilt page did not reload the new repository');
  await flush();
  assert.equal(betaBranchReads(), 2, 'exactly one page logic should respond to the rebuilt page');
  assert.equal(alpha.calls.length, alphaReads, 'the previous repository must no longer be read');
});

test('切到别的标签页再切回后页面重新加载，并回到之前查看的分支', async () => {
  const head = 'a'.repeat(40);
  const git = createGit('/repos/alpha', head);
  const h = harness({ resolution: { kind: 'repo', git, repoRoot: git.root } });

  await h.provider.show(git, git.root);
  h.open();
  h.page.view.emit({ type: 'ready' });
  await waitFor(() => h.page.messages.some((msg) => msg.type === 'commits'), 'initial load missing');
  const loadedBefore = h.page.messages.filter((msg) => msg.type === 'commits').length;

  // 切到「终端」：页面上下文被回收，期间不应有任何刷新
  h.page.view.setVisible(false);
  await h.provider.show(git, git.root);
  assert.equal(h.page.messages.filter((msg) => msg.type === 'commits').length, loadedBefore);

  // 切回 Git Log：VS Code 重新加载页面，页面脚本再次宣告就绪
  h.page.view.setVisible(true);
  h.page.view.emit({ type: 'ready' });
  await waitFor(
    () => h.page.messages.filter((msg) => msg.type === 'commits').length > loadedBefore,
    'page was not restored after becoming visible',
  );
  const lastInit = h.page.messages.filter((msg) => msg.type === 'init').at(-1);
  assert.equal(lastInit.currentRef, 'main');
});

test('面板中打开的 diff 落在当前活动的编辑组，而不是占用固定的编辑器列', async () => {
  const head = 'a'.repeat(40);
  const git = createGit('/repos/alpha', head);
  const h = harness({ resolution: { kind: 'repo', git, repoRoot: git.root } });

  await h.provider.show(git, git.root);
  h.open();
  h.page.view.emit({ type: 'ready' });
  await waitFor(() => h.page.messages.some((msg) => msg.type === 'commits'), 'initial load missing');

  h.page.view.emit({ type: 'selectCommit', hash: head, parents: [] });
  await waitFor(() => h.page.messages.some((msg) => msg.type === 'files'), 'changed files were not loaded');
  h.page.view.emit({ type: 'openDiff', hash: head, parent: '', file: 'a.ts' });
  await waitFor(() => h.executed.some((cmd) => cmd.command === 'vscode.diff'), 'diff was not opened');

  const diff = h.executed.find((cmd) => cmd.command === 'vscode.diff');
  assert.equal(diff.args[3].viewColumn, -1, 'diff must open in the active editor group');
});

test('改为面板展示时，已开在编辑器标签页的 Git Log 会被关闭', async () => {
  const head = 'a'.repeat(40);
  const git = createGit('/repos/alpha', head);
  const h = harness({ resolution: { kind: 'repo', git, repoRoot: git.root } });

  // 先在编辑器标签页中打开 Git Log
  await h.GitLogPanel.show(git, git.root, '/extension', { appendLine() {} }, undefined, false);
  assert.equal(h.editorDisposed, false);

  await h.provider.show(git, git.root);
  assert.equal(h.editorDisposed, true, 'the editor tab must be closed so that only one Git Log page exists');
  assert.ok(h.executed.some((cmd) => cmd.command === 'gitJetLog.logPanel.focus'));
});

test('扩展卸载后页面消息不再触发任何读取', async () => {
  const head = 'a'.repeat(40);
  const git = createGit('/repos/alpha', head);
  const h = harness({ resolution: { kind: 'repo', git, repoRoot: git.root } });

  await h.provider.show(git, git.root);
  h.open();
  h.page.view.emit({ type: 'ready' });
  await waitFor(() => h.page.messages.some((msg) => msg.type === 'commits'), 'initial load missing');
  const reads = git.calls.length;

  // 扩展停用：先由入口统一清理，再释放视图提供者
  h.GitLogPanel.disposeAll();
  h.provider.dispose();
  assert.equal(h.GitLogPanel.current, undefined);

  h.page.view.emit({ type: 'ready' });
  h.page.view.emit({ type: 'refresh' });
  await flush();
  assert.equal(git.calls.length, reads, 'a disposed page must not read the repository');
});

test('工作区没有 Git 仓库时在页面中给出提示', async () => {
  const h = harness();

  h.open();
  h.page.view.emit({ type: 'ready' });
  await waitFor(() => h.page.messages.some((msg) => msg.type === 'error'), 'no error was shown');

  const error = h.page.messages.find((msg) => msg.type === 'error');
  assert.equal(error.message, '当前工作区未发现 Git 仓库');
  assert.equal(h.GitLogPanel.current, undefined);
});

test('工作区中有多个仓库且没有可沿用的选择时，在页面中提示而不自行选定', async () => {
  const h = harness({ resolution: { kind: 'ambiguous' } });

  h.open();
  h.page.view.emit({ type: 'ready' });
  await waitFor(() => h.page.messages.some((msg) => msg.type === 'error'), 'no hint was shown');

  const error = h.page.messages.find((msg) => msg.type === 'error');
  assert.match(error.message, /多个 Git 仓库/);
  assert.equal(h.GitLogPanel.current, undefined, 'no repository must be picked without the user');
  assert.deepEqual(h.executed, []);
});

test('等待选定仓库期间用户已主动打开页面时，自动打开不再覆盖', async () => {
  const alpha = createGit('/repos/alpha', 'a'.repeat(40));
  const beta = createGit('/repos/beta', 'c'.repeat(40));
  const h = harness();
  let finishResolving;

  // 面板视图还没有页面逻辑，而仓库判定迟迟没有结果（相当于用户还停在仓库选择框上）
  h.setResolver(() => new Promise((resolve) => { finishResolving = resolve; }));
  h.open();
  h.page.view.emit({ type: 'ready' });
  await waitFor(() => finishResolving, 'auto open did not start');

  // 等待期间用户通过 Blame 主动打开了另一个仓库，并定位到某个提交
  await h.provider.show(beta, beta.root, beta.head, 'code.ts');
  const betaReads = beta.calls.length;

  // 仓库判定随后才有结果
  finishResolving({ kind: 'repo', git: alpha, repoRoot: alpha.root });
  await flush();

  assert.equal(h.GitLogPanel.current.repoRoot, beta.root, 'the repository the user opened must be kept');
  assert.equal(beta.calls.length, betaReads, 'the page the user opened must not be reloaded');
  assert.equal(alpha.calls.length, 0, 'the outdated auto open must not touch the other repository');
  assert.deepEqual(h.page.messages.filter((msg) => msg.type === 'init').map((msg) => msg.repoName), ['beta']);
});

test('扩展卸载后，尚未完成的自动打开不再展示', async () => {
  const git = createGit('/repos/alpha', 'a'.repeat(40));
  const h = harness();
  let finishResolving;

  h.setResolver(() => new Promise((resolve) => { finishResolving = resolve; }));
  h.open();
  h.page.view.emit({ type: 'ready' });
  await waitFor(() => finishResolving, 'auto open did not start');

  h.provider.dispose();
  finishResolving({ kind: 'repo', git, repoRoot: git.root });
  await flush();

  assert.equal(h.GitLogPanel.current, undefined, 'no page logic may be created after dispose');
  assert.equal(git.calls.length, 0, 'no repository may be read after dispose');
  assert.deepEqual(h.executed, []);
});

test('页面不在前台时仓库变化只做标记，页面重新就绪后丢弃旧缓存再刷新', async () => {
  const head = 'a'.repeat(40);
  const git = createGit('/repos/alpha', head);
  const h = harness({ resolution: { kind: 'repo', git, repoRoot: git.root } });

  await h.provider.show(git, git.root);
  h.open();
  h.page.view.emit({ type: 'ready' });
  await waitFor(() => h.page.messages.some((msg) => msg.type === 'commits'), 'initial load missing');
  const reads = git.calls.length;

  // 统计分页缓存被清空的次数
  const sessions = h.GitLogPanel.current.sessions;
  const realClear = sessions.clear.bind(sessions);
  let cleared = 0;
  sessions.clear = () => { cleared += 1; realClear(); };

  // 切到别的标签页后，在 Commit 视图里提交：页面不在前台，不应读取仓库
  h.page.view.setVisible(false);
  h.GitLogPanel.refreshIfOpen(git.root);
  await flush();
  assert.equal(git.calls.length, reads, 'no repository read while the page is hidden');
  assert.equal(cleared, 0, 'nothing to discard before the page comes back');

  // 切回来后页面重新就绪：旧的分页与图谱状态被丢弃，按最新历史重新加载
  h.page.view.setVisible(true);
  h.page.view.emit({ type: 'ready' });
  await waitFor(() => git.calls.length > reads, 'no refresh after the page became ready');
  assert.equal(cleared, 1, 'stale history must be discarded once the page is ready');
});
