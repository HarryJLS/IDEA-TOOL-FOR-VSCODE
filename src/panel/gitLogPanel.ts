import * as path from 'path';
import * as vscode from 'vscode';
import type {
  BranchAction,
  BranchRef,
  FileNode,
  FromWebview,
  GitCommand,
  LogRow,
  ToWebview,
} from '../types';
import { GraphLayout } from '../git/graphLayout';
import { buildLogArgs, parseLog } from '../git/logParser';
import { listBranches } from '../git/branches';
import { resolveGitDir } from '../git/commit';
import { buildFileTree, listChangedFiles } from '../git/fileTree';
import type { IGitService } from '../git/gitService';
import {
  beginDiffOpen,
  closeOtherDiffTabs,
  isLatestDiffOpen,
  type DiffNavigator,
  type OpenedDiffInfo,
} from '../provider/diffNavigator';
import { buildSnapshotUri, EMPTY_TREE_REF, GitContentProvider } from '../provider/gitContentProvider';
import { buildHtml, getNonce } from './html';

/** 单个 ref 的分页游标与 graph 状态；不同分支各自独立，避免连线串扰 */
interface LogSession {
  layout: GraphLayout;
  loaded: number;
  hasMore: boolean;
  hashes: Set<string>;
}

/** 当前提交的扁平文件列表与浏览位置，供 diff 跨文件跳转使用 */
interface DiffSessionState {
  hash: string;
  parents: string[];
  files: FileNode[];
  index: number;
  /** 按需懒构建的 O(1) 索引：`${leftUri}\0${rightUri}` -> 文件下标 */
  tabIndex?: Map<string, number>;
  /** 按需懒构建的 O(1) 索引：单个 diff URI（优先右侧，次选左侧）-> 文件下标 */
  editorIndex?: Map<string, number>;
}

/**
 * Git Log 面板：三栏 Webview 的唯一宿主。
 *
 * 生命周期与低资源策略：
 * - 全局单例，重复打开只做 reveal；
 * - retainContextWhenHidden=false，面板切走后 Webview 上下文直接销毁，
 *   这是整个插件内存占用最大的一块，必须让它随面板一起释放；
 * - 所有 git 调用都在面板侧串行发起，前端只负责渲染，不持有连接。
 */
export class GitLogPanel {
  private static current: GitLogPanel | undefined;
  private static navigator: DiffNavigator | undefined;
  private static contentProvider: GitContentProvider | undefined;
  private static onDidMutateRepo: ((repoRoot: string) => void) | undefined;

  private readonly disposables: vscode.Disposable[] = [];
  private readonly sessions = new Map<string, LogSession>();
  private readonly pageSize: number;
  private readonly autoRefresh: boolean;

  private currentRef = '';
  /** 请求序号：快速切换分支时丢弃过期结果，防止旧响应覆盖新分支 */
  private requestSeq = 0;
  private fileSeq = 0;
  /** 当前提交的扁平文件列表与浏览位置，供 diff 标题栏和快捷键的跨文件更改跳转使用 */
  private diffState: DiffSessionState | null = null;
  private loadingMore = false;
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private webviewReady = false;
  private pendingCommit: { hash: string; file?: string } | undefined;
  private navigationSeq = 0;

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly git: IGitService,
    private readonly repoRoot: string,
    /** 与扩展共用的输出通道，pull/push 的详细结果写这里而不是打断用户 */
    private readonly output: vscode.OutputChannel,
  ) {
    const cfg = vscode.workspace.getConfiguration('gitJetLog');
    this.pageSize = Math.max(50, cfg.get<number>('pageSize', 200));
    this.autoRefresh = cfg.get<boolean>('autoRefresh', true);

    // localResourceRoots 已在 createWebviewPanel 时随 options 一并设置，这里无需重复配置
    this.registerEvents();
    if (this.autoRefresh) this.setupWatcher();
  }

  /** 打开（或复用）面板 */
  static async show(
    git: IGitService,
    repoRoot: string,
    extensionUri: vscode.Uri,
    output: vscode.OutputChannel,
    commitHash?: string,
    preserveFocus = false,
    commitFile?: string,
  ): Promise<void> {
    const existing = GitLogPanel.current;
    if (existing) {
      if (existing.repoRoot === repoRoot) {
        if (commitHash) {
          existing.pendingCommit = { hash: commitHash, file: commitFile };
          existing.navigationSeq++;
          existing.requestSeq++;
          existing.loadingMore = false;
        }
        existing.panel.reveal(undefined, preserveFocus);
        if (commitHash && existing.webviewReady) await existing.revealPendingCommit();
        return;
      }
      // 换了仓库，旧面板的数据已经无意义；dispose 会经 onDidDispose 走到 close 完成清理
      existing.panel.dispose();
    }

    const panel = vscode.window.createWebviewPanel(
      'gitJetLog',
      `Git Log — ${path.basename(repoRoot)}`,
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        // 关键：不可见时销毁 Webview 上下文，把内存还给系统
        retainContextWhenHidden: false,
        localResourceRoots: [
          vscode.Uri.joinPath(extensionUri, 'media'),
          vscode.Uri.joinPath(extensionUri, 'dist'),
        ],
      },
    );

    const instance = new GitLogPanel(panel, git, repoRoot, output);
    instance.pendingCommit = commitHash ? { hash: commitHash, file: commitFile } : undefined;
    panel.webview.html = buildHtml(panel.webview, extensionUri, getNonce());
    GitLogPanel.current = instance;

    const inBelowGroup = vscode.workspace
      .getConfiguration('gitJetLog')
      .get<boolean>('openInBelowGroup', true);
    if (inBelowGroup) {
      await movePanelToBelowGroup(panel);
    }
  }

  /** 绑定全局跨文件 Diff 导航器，使 Git Log 提交中的 diff 支持「跨文件更改跳转 + 文件树高亮同步」 */
  static bindNavigator(navigator: DiffNavigator): void {
    GitLogPanel.navigator = navigator;
    navigator.registerSource({
      id: 'log',
      getCurrentDiff: () => GitLogPanel.current?.getCurrentDiffInfo(),
      syncFromTab: (original, modified) => GitLogPanel.current?.syncDiffFromTab(original, modified),
      openAdjacentDiff: (delta) =>
        GitLogPanel.current ? GitLogPanel.current.openAdjacentDiff(delta) : Promise.resolve(undefined),
    });
  }

  /** 绑定全局快照内容提供者，防止多仓库切换时 Git Log 打开 diff 读错仓库 */
  static bindContentProvider(provider: GitContentProvider): void {
    GitLogPanel.contentProvider = provider;
  }

  /** 绑定仓库变更回调，使检出/拉取/合并后自动同步刷新左侧 Commit 视图 */
  static bindCommitViewRefresh(cb: (repoRoot: string) => void): void {
    GitLogPanel.onDidMutateRepo = cb;
  }

  /** 扩展卸载时统一清理，防止 Webview 与 watcher 泄漏 */
  static disposeAll(): void {
    GitLogPanel.current?.panel.dispose();
  }

  /** Commit 视图执行提交/回滚/储藏后，若对应仓库的 Git Log 面板正打开则同步刷新 */
  static refreshIfOpen(repoRoot: string): void {
    const current = GitLogPanel.current;
    if (!current || current.disposed) return;
    if (path.resolve(current.repoRoot) !== path.resolve(repoRoot)) return;
    void current.refresh();
  }

  private registerEvents(): void {
    this.panel.onDidChangeViewState((e) => {
      if (!e.webviewPanel.visible) this.webviewReady = false;
    }, null, this.disposables);
    this.panel.webview.onDidReceiveMessage(
      (msg: FromWebview) => {
        void this.handleMessage(msg);
      },
      null,
      this.disposables,
    );

    this.panel.onDidDispose(
      () => {
        this.close();
      },
      null,
      this.disposables,
    );

    if (typeof vscode.window.onDidChangeActiveTextEditor === 'function') {
      vscode.window.onDidChangeActiveTextEditor(
        (editor) => {
          this.syncActiveDiffEditor(editor);
        },
        null,
        this.disposables,
      );
    }
  }

  private async handleMessage(msg: FromWebview): Promise<void> {
    if (this.disposed) return;

    switch (msg.type) {
      case 'ready':
        this.webviewReady = false;
        await this.bootstrap(this.pendingCommit?.hash ?? (this.currentRef || undefined));
        if (this.disposed) return;
        this.webviewReady = true;
        await this.revealPendingCommit();
        return;
      case 'setRef':
        this.pendingCommit = undefined;
        this.navigationSeq++;
        await this.loadFirstPage(msg.ref);
        return;
      case 'loadMore':
        await this.loadMore(msg.ref);
        return;
      case 'selectCommit':
        await this.loadFiles(msg.hash, msg.parents);
        return;
      case 'openDiff':
        await this.openDiff(msg.hash, msg.parent, msg.file, msg.oldPath);
        return;
      case 'refresh':
        await this.refresh();
        return;
      case 'gitCommand':
        await this.runGitCommand(msg.command);
        return;
      case 'branchAction':
        await this.runBranchAction(msg.action, msg.branch);
        return;
    }
  }

  /** 已加载的提交直接定位；较早或其他分支的提交按该 hash 加载一页历史。 */
  private async revealPendingCommit(): Promise<void> {
    const target = this.pendingCommit;
    if (!target || !this.webviewReady || this.disposed) return;
    const { hash, file } = target;
    const token = this.navigationSeq;
    if (!this.sessions.get(this.currentRef)?.hashes.has(hash)) {
      await this.loadFirstPage(hash);
    }
    if (this.disposed || token !== this.navigationSeq || this.pendingCommit !== target) return;
    if (!this.sessions.get(this.currentRef)?.hashes.has(hash)) return;
    this.pendingCommit = undefined;
    this.post({ type: 'loading', on: false });
    this.post({ type: 'revealCommit', hash, file });
  }

  /** 左侧工具栏的 Git 命令；写操作先弹确认，避免误触 */
  private async runGitCommand(command: GitCommand): Promise<void> {
    if (command === 'refresh') {
      await this.refresh();
      return;
    }

    if (command === 'pull' || command === 'push') {
      const ok = await vscode.window.showWarningMessage(
        `确认执行 git ${command}？`,
        { modal: true },
        '执行',
      );
      if (ok !== '执行') return;
    }

    try {
      const out = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: `git ${command}` },
        () => this.git.run([command]),
      );
      // 详细输出只进输出通道，界面只给一条完成提示
      this.output.appendLine(`$ git ${command}\n${out.slice(-4000)}`);
      void vscode.window.setStatusBarMessage(`git ${command} 完成`, 3000);
      if (command === 'pull' || command === 'push') {
        GitLogPanel.onDidMutateRepo?.(this.repoRoot);
      }
      await this.refresh();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.output.appendLine(`$ git ${command}\n失败：${message}`);
      void vscode.window.showErrorMessage(`git ${command} 失败：${message}`);
    }
  }

  /** 分支右键菜单动作 */
  private async runBranchAction(action: BranchAction, branch: string): Promise<void> {
    try {
      switch (action) {
        case 'checkout': {
          // 远程分支要检出成同名本地分支，否则会进入 detached HEAD；
          // 多 remote 存在同名分支时显式指定 --track 避免歧义失败。
          const branches = await listBranches(this.git);
          const ref = branches.find((b) => b.name === branch);
          const localName = ref?.isRemote ? branch.slice(branch.indexOf('/') + 1) : branch;
          const hasLocal = branches.some((b) => !b.isRemote && b.name === localName);
          const args =
            ref?.isRemote && !hasLocal
              ? ['checkout', '-b', localName, '--track', branch]
              : ['checkout', localName];
          await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Window, title: `检出 ${localName}` },
            () => this.git.run(args),
          );
          this.currentRef = localName;
          break;
        }
        case 'create': {
          const name = await vscode.window.showInputBox({
            prompt: `从 ${branch} 新建分支`,
            placeHolder: '新分支名',
            validateInput: validateBranchName,
          });
          if (!name) return;
          const trimmed = name.trim();
          await this.git.run(['checkout', '-b', trimmed, branch]);
          this.currentRef = trimmed;
          break;
        }
        case 'rename': {
          const name = await vscode.window.showInputBox({
            prompt: '重命名分支',
            value: branch,
            validateInput: validateBranchName,
          });
          if (!name || name.trim() === branch) return;
          const trimmed = name.trim();
          await this.git.run(['branch', '-m', '--', branch, trimmed]);
          if (this.currentRef === branch) this.currentRef = trimmed;
          break;
        }
        case 'delete': {
          const ok = await vscode.window.showWarningMessage(
            `确认删除分支 ${branch}？该操作不可撤销。`,
            { modal: true },
            '删除',
          );
          if (ok !== '删除') return;
          // 用 -D：用户已经过二次确认，避免 -d 因未合并而失败造成困惑
          await this.git.run(['branch', '-D', '--', branch]);
          if (this.currentRef === branch) this.currentRef = '';
          break;
        }
        case 'merge': {
          const current = await this.currentBranchName();
          if (!current) {
            void vscode.window.showWarningMessage('当前处于 detached HEAD，无法合并。');
            return;
          }
          if (current === branch) return;

          const ok = await vscode.window.showWarningMessage(
            `确认把 ${branch} 合并到 ${current}？可能产生冲突。`,
            { modal: true },
            '合并',
          );
          if (ok !== '合并') return;
          await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Window, title: `合并 ${branch}` },
            // --no-edit 避免在扩展里打开编辑器等待提交信息
            () => this.git.run(['merge', '--no-edit', '--', branch]),
          );
          break;
        }
        case 'update': {
          const ok = await vscode.window.showWarningMessage(
            `确认更新分支 ${branch}？`,
            { modal: true },
            '更新',
          );
          if (ok !== '更新') return;
          await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Window, title: `更新 ${branch}` },
            () => this.updateBranch(branch),
          );
          break;
        }
        case 'push': {
          const ok = await vscode.window.showWarningMessage(
            `确认推送分支 ${branch}？`,
            { modal: true },
            '推送',
          );
          if (ok !== '推送') return;
          await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Window, title: `推送 ${branch}` },
            () => this.pushBranch(branch),
          );
          break;
        }
      }
      GitLogPanel.onDidMutateRepo?.(this.repoRoot);
      await this.refresh();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      void vscode.window.showErrorMessage(`操作失败：${message}`);
    }
  }

  /** 当前所在分支名；detached HEAD 时返回空串 */
  private async currentBranchName(): Promise<string> {
    const branches = await listBranches(this.git);
    return branches.find((b) => b.isCurrent)?.name ?? '';
  }

  /**
   * Update：把分支更新到远端最新。
   * - 当前分支：直接 pull（可能产生合并提交，由用户确认过）
   * - 非当前分支：用 fetch 的 refspec 快进本地分支，不碰工作区
   * - 远程分支：只 fetch 对应的 remote
   */
  private async updateBranch(branch: string): Promise<void> {
    const branches = await listBranches(this.git);
    const ref = branches.find((b) => b.name === branch);

    if (ref?.isRemote) {
      await this.git.run(['fetch', branch.split('/')[0]]);
      return;
    }

    if (ref?.isCurrent) {
      await this.git.run(['pull']);
      return;
    }

    if (!ref?.upstream) {
      void vscode.window.showInformationMessage(`分支 ${branch} 没有上游分支，已跳过更新。`);
      return;
    }

    const remote = ref.upstream.split('/')[0];
    const remoteBranch = ref.upstream.slice(remote.length + 1);
    // 非当前分支下，这个 refspec 可以安全地快进本地分支
    await this.git.run(['fetch', remote, `${remoteBranch}:${branch}`]);
  }

  /** Push：只允许推当前分支；没有上游时自动建立跟踪关系 */
  private async pushBranch(branch: string): Promise<void> {
    const branches = await listBranches(this.git);
    const ref = branches.find((b) => b.name === branch);

    if (!ref?.isCurrent) {
      void vscode.window.showWarningMessage(`请先检出分支 ${branch} 后再推送。`);
      return;
    }

    const args = ref.upstream ? ['push'] : ['push', '-u', 'origin', branch];
    await this.git.run(args);
  }

  /** 首次加载：先取分支列表，再加载默认分支的第一页 */
  private async bootstrap(preferredRef?: string): Promise<void> {
    try {
      const branches = await listBranches(this.git);
      if (this.disposed) return;

      // 空仓库没有引用，git log HEAD 会直接报错；这里提前给出可读提示
      if (branches.length === 0 && !preferredRef) {
        this.post({ type: 'init', repoName: path.basename(this.repoRoot), branches: [], currentRef: 'HEAD' });
        this.post({ type: 'error', message: '当前仓库还没有任何提交' });
        return;
      }

      const ref = preferredRef || this.pickDefaultRef(branches);
      this.post({ type: 'init', repoName: path.basename(this.repoRoot), branches, currentRef: ref });
      await this.loadFirstPage(ref);
    } catch (e) {
      this.postError(e);
    }
  }

  /** 优先当前分支，其次第一个本地分支，最后退回 HEAD */
  private pickDefaultRef(branches: BranchRef[]): string {
    const current = branches.find((b) => b.isCurrent);
    if (current) return current.name;
    const local = branches.find((b) => !b.isRemote);
    return local ? local.name : 'HEAD';
  }

  /** 加载某个 ref 的第一页，并重置该 ref 的 graph 状态 */
  private async loadFirstPage(ref: string): Promise<void> {
    const token = ++this.requestSeq;
    this.post({ type: 'loading', on: true });

    try {
      const commits = parseLog(await this.git.run(buildLogArgs(ref, 0, this.pageSize)));
      if (this.disposed || token !== this.requestSeq) return;

      this.fileSeq++;
      this.diffState = null;

      // graph 布局必须从空状态开始，否则和该 ref 的上一轮历史对不上
      const layout = new GraphLayout();
      const rows: LogRow[] = commits.map((c) => ({ ...c, graph: layout.add(c) }));
      const hasMore = commits.length === this.pageSize;

      // Blame 可不断定位到不同 hash；旧的临时历史不再使用，避免累积缓存。
      for (const key of this.sessions.keys()) {
        if (key !== ref && /^[\da-f]{40,64}$/.test(key)) this.sessions.delete(key);
      }
      this.sessions.set(ref, { layout, loaded: commits.length, hasMore, hashes: new Set(commits.map((c) => c.hash)) });
      this.currentRef = ref;
      this.loadingMore = false;

      this.post({ type: 'commits', ref, rows, hasMore, reset: true });
    } catch (e) {
      if (token === this.requestSeq) this.postError(e);
    } finally {
      if (token === this.requestSeq) this.post({ type: 'loading', on: false });
    }
  }

  /** 追加下一页；graph 从上一页的 lane 状态继续，保证连线连续 */
  private async loadMore(ref: string): Promise<void> {
    const session = this.sessions.get(ref);
    if (!session || !session.hasMore || this.loadingMore) return;

    const token = this.requestSeq;
    this.loadingMore = true;

    try {
      const commits = parseLog(await this.git.run(buildLogArgs(ref, session.loaded, this.pageSize)));
      // 请求期间用户可能已切换分支，此时结果必须丢弃
      if (this.disposed || token !== this.requestSeq) return;

      const rows: LogRow[] = commits.map((c) => ({ ...c, graph: session.layout.add(c) }));
      for (const commit of commits) session.hashes.add(commit.hash);
      session.loaded += commits.length;
      session.hasMore = commits.length === this.pageSize;

      this.post({ type: 'commits', ref, rows, hasMore: session.hasMore, reset: false });
    } catch (e) {
      this.postError(e);
    } finally {
      this.loadingMore = false;
    }
  }

  /** 加载选中提交的文件变更树 */
  private async loadFiles(hash: string, parents: string[]): Promise<void> {
    const token = ++this.fileSeq;

    try {
      const changes = await listChangedFiles(this.git, hash, parents);
      // 用户可能快速连续点击不同提交，只保留最后一次的结果
      if (this.disposed || token !== this.fileSeq) return;

      const files = buildFileTree(changes);
      // 记录扁平顺序，diff 跨文件更改导航按此深度优先顺序推进；URI 索引在需要同步时按需懒构建
      this.diffState = { hash, parents, files: flattenFiles(files), index: -1 };

      this.post({ type: 'files', hash, files, fileCount: changes.length });
    } catch (e) {
      this.postError(e);
    }
  }

  /** 用 VS Code 原生 diff 视图打开文件对比，并默认定位到首处更改 */
  private async openDiff(hash: string, _parent: string, file: string, oldPath?: string): Promise<void> {
    const state = this.diffState;
    let resolvedOldPath = oldPath;

    if (state && state.hash === hash) {
      // 记录当前位置，让 diff 跨文件跳转知道从哪个文件继续
      const idx = state.files.findIndex((f) => f.path === file);
      if (idx >= 0) {
        state.index = idx;
        resolvedOldPath = resolvedOldPath ?? state.files[idx].oldPath;
      }
    }

    const opened = await this.openDiffFor(file, resolvedOldPath);
    if (opened && GitLogPanel.navigator) {
      GitLogPanel.navigator.notifyDiffOpened('log');
      await GitLogPanel.navigator.revealOpenedDiff(opened, 'first');
    }
  }

  /**
   * 真正打开 diff。
   * 固定放到面板之外的编辑组（上下分屏时就是上方），否则会把 Git Log 面板顶掉。
   */
  private async openDiffFor(file: string, oldPath?: string): Promise<OpenedDiffInfo | undefined> {
    const state = this.diffState;
    if (!state) return undefined;

    GitLogPanel.contentProvider?.bind(this.git);

    const parent = state.parents[0] ?? '';
    const idx = state.files.findIndex((f) => f.path === file);
    const node = idx >= 0
      ? state.files[idx]
      : { name: path.posix.basename(file), path: file, type: 'file' as const, oldPath };
    const { leftUri, rightUri } = this.diffUrisFor(state, node);
    const title = `${path.posix.basename(file)} (${(parent || 'empty').slice(0, 7)} ↔ ${state.hash.slice(0, 7)})`;

    const openToken = beginDiffOpen();
    await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, title, {
      preview: true,
      viewColumn: this.diffColumn(),
    });

    if (this.disposed || this.diffState !== state || !isLatestDiffOpen(openToken)) return undefined;
    await closeOtherDiffTabs(leftUri, rightUri, openToken);
    if (this.disposed || this.diffState !== state || !isLatestDiffOpen(openToken)) return undefined;

    return {
      leftUri,
      rightUri,
      filePath: file,
      index: idx >= 0 ? idx : Math.max(0, state.index),
      total: state.files.length,
    };
  }

  /** 面板所在列之外的那一列；上下分屏时通常就是上方的编辑区 */
  private diffColumn(): vscode.ViewColumn {
    return this.panel.viewColumn === vscode.ViewColumn.One
      ? vscode.ViewColumn.Two
      : vscode.ViewColumn.One;
  }

  /** 供 diff 标题栏按钮与快捷键调用：在当前提交内连续浏览更改，越过首尾自动切换相邻文件 */
  static navigateDiff(delta: number): Promise<void> {
    const step: -1 | 1 = delta >= 0 ? 1 : -1;
    if (GitLogPanel.navigator) {
      return GitLogPanel.navigator.navigate(step, 'log');
    }
    return GitLogPanel.current
      ? GitLogPanel.current.openAdjacentDiff(step).then(() => undefined)
      : Promise.resolve();
  }

  /** 返回当前提交中正在浏览的 Diff 信息 */
  private getCurrentDiffInfo(): OpenedDiffInfo | undefined {
    const state = this.diffState;
    if (!state || state.files.length === 0 || state.index < 0 || state.index >= state.files.length) {
      return undefined;
    }
    const file = state.files[state.index];
    const { leftUri, rightUri } = this.diffUrisFor(state, file);
    return {
      leftUri,
      rightUri,
      filePath: file.path,
      index: state.index,
      total: state.files.length,
    };
  }

  /** 懒构建当前提交的 URI 反查索引，确保重复切标签页时 O(1) 命中且未打开 diff 时零开销 */
  private ensureDiffIndexes(state: DiffSessionState): {
    tabIndex: Map<string, number>;
    editorIndex: Map<string, number>;
  } {
    if (state.tabIndex && state.editorIndex) {
      return { tabIndex: state.tabIndex, editorIndex: state.editorIndex };
    }
    const tabIndex = new Map<string, number>();
    const editorIndex = new Map<string, number>();
    const rightUris: string[] = [];
    for (let i = 0; i < state.files.length; i++) {
      const { leftUri, rightUri } = this.diffUrisFor(state, state.files[i]);
      const leftStr = leftUri.toString();
      const rightStr = rightUri.toString();
      tabIndex.set(`${leftStr}\0${rightStr}`, i);
      if (!editorIndex.has(leftStr)) editorIndex.set(leftStr, i);
      rightUris.push(rightStr);
    }
    for (let i = 0; i < rightUris.length; i++) {
      editorIndex.set(rightUris[i], i);
    }
    state.tabIndex = tabIndex;
    state.editorIndex = editorIndex;
    return { tabIndex, editorIndex };
  }

  /** 根据当前活动 Diff 标签页反查本提交对应文件，并同步右下角文件树高亮 */
  private syncDiffFromTab(original: vscode.Uri, modified: vscode.Uri): OpenedDiffInfo | undefined {
    const state = this.diffState;
    if (!state || state.files.length === 0) return undefined;

    const { tabIndex } = this.ensureDiffIndexes(state);
    const idx = tabIndex.get(`${original.toString()}\0${modified.toString()}`);
    if (idx === undefined) return undefined;

    if (idx !== state.index) {
      state.index = idx;
      this.post({ type: 'selectFile', hash: state.hash, file: state.files[idx].path });
    }
    const file = state.files[idx];
    const { leftUri, rightUri } = this.diffUrisFor(state, file);
    return {
      leftUri,
      rightUri,
      filePath: file.path,
      index: idx,
      total: state.files.length,
    };
  }

  /** 切换到本提交中的上一个/下一个变更文件，并同步高亮右下角文件树 */
  private async openAdjacentDiff(delta: -1 | 1): Promise<OpenedDiffInfo | undefined> {
    const state = this.diffState;
    if (!state || state.files.length === 0) return undefined;

    const count = state.files.length;
    // 首尾循环，避免到端点后按钮失效
    const next =
      state.index < 0 ? (delta > 0 ? 0 : count - 1) : (state.index + delta + count) % count;

    state.index = next;
    const file = state.files[next];
    this.post({ type: 'selectFile', hash: state.hash, file: file.path });
    return this.openDiffFor(file.path, file.oldPath);
  }

  /** 手动切换已打开的同提交 diff 编辑器时，同步右下角文件树高亮与当前索引 */
  private syncActiveDiffEditor(editor: vscode.TextEditor | undefined): void {
    const state = this.diffState;
    if (!editor || !state || state.files.length === 0) return;
    const uri = editor.document?.uri;
    if (!uri || uri.scheme !== GitContentProvider.scheme) return;

    const { editorIndex } = this.ensureDiffIndexes(state);
    const idx = editorIndex.get(uri.toString());
    if (idx === undefined || idx === state.index) return;

    state.index = idx;
    this.post({ type: 'selectFile', hash: state.hash, file: state.files[idx].path });
  }

  private diffUrisFor(
    state: DiffSessionState,
    file: Pick<FileNode, 'path' | 'oldPath' | 'status'>,
  ): { leftUri: vscode.Uri; rightUri: vscode.Uri } {
    const parent = state.parents[0] ?? '';
    const leftRef = parent || EMPTY_TREE_REF;
    // 删除的文件右侧没有内容，用空树做右值，diff 才会显示成「整文件删除」
    const rightRef = file.status === 'D' ? EMPTY_TREE_REF : state.hash;
    return {
      leftUri: buildSnapshotUri(file.oldPath ?? file.path, leftRef),
      rightUri: buildSnapshotUri(file.path, rightRef),
    };
  }

  /** 手动或自动刷新；rebase/amend 会改写历史，因此清空所有分页缓存 */
  private async refresh(): Promise<void> {
    if (this.disposed) return;
    this.sessions.clear();
    await this.bootstrap(this.currentRef || undefined);
  }

  /**
   * 监听 refs 变化触发刷新。
   * 使用实际 git dir（兼容 worktree 与 submodule），只监听体积很小的元数据，
   * 不监听 objects，避免大仓库下 watcher 自身成为 CPU 热点。
   */
  private setupWatcher(): void {
    void resolveGitDir(this.git).then((gitDir) => {
      if (this.disposed) return;
      const base = gitDir || path.join(this.repoRoot, '.git');
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(base, '{HEAD,packed-refs,refs/**}'),
      );

      const schedule = (): void => this.scheduleRefresh();
      watcher.onDidChange(schedule, null, this.disposables);
      watcher.onDidCreate(schedule, null, this.disposables);
      watcher.onDidDelete(schedule, null, this.disposables);
      this.disposables.push(watcher);
    });
  }

  /** 600ms 防抖；面板不可见时完全跳过，保证空闲 CPU 占用接近 0 */
  private scheduleRefresh(): void {
    if (this.disposed || !this.panel.visible) return;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      void this.refresh();
    }, 600);
  }

  private post(msg: ToWebview): void {
    if (this.disposed) return;
    // 面板隐藏后 Webview 上下文已被销毁，postMessage 失败属于预期，静默忽略
    void this.panel.webview.postMessage(msg).then(undefined, () => undefined);
  }

  private postError(e: unknown): void {
    this.post({ type: 'error', message: e instanceof Error ? e.message : String(e) });
  }

  /** 释放面板自身持有的资源；不重复 dispose panel，避免与 onDidDispose 递归 */
  private close(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (GitLogPanel.current === this) GitLogPanel.current = undefined;

    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
    this.sessions.clear();
    this.diffState = null;
  }
}

/** 校验用户输入的分支名，拒绝空串、空白符以及会被 git 误解析为选项的前导 `-` */
function validateBranchName(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return '分支名不能为空';
  if (trimmed.startsWith('-')) return '分支名不能以 - 开头';
  if (/\s/.test(trimmed)) return '分支名不能包含空白字符';
  return undefined;
}

/** 把文件树扁平化，得到与界面展示一致的深度优先文件顺序 */
function flattenFiles(nodes: FileNode[], out: FileNode[] = []): FileNode[] {
  for (const node of nodes) {
    if (node.type === 'dir') {
      flattenFiles(node.children ?? [], out);
    } else {
      out.push(node);
    }
  }
  return out;
}

/**
 * 把面板落到下方的编辑器组，形成上下分屏；两者之间的分隔条由 VS Code 原生提供，可直接拖动调整高度。
 *
 * 为什么不用 splitEditorDown：该命令会把当前编辑器「复制」一份到下方组，多出一个多余标签；
 * moveEditorToBelowGroup 只做移动，且下方组不存在时会自动创建。
 */
async function movePanelToBelowGroup(panel: vscode.WebviewPanel): Promise<void> {
  // 先把焦点给到面板，否则命令可能作用到别的编辑器上
  panel.reveal(undefined, false);

  try {
    await vscode.commands.executeCommand('workbench.action.moveEditorToBelowGroup');
  } catch {
    // 个别布局或版本下命令不可用，保留当前位置即可，不影响功能
  }
}
