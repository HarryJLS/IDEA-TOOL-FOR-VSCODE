import * as path from 'path';
import * as vscode from 'vscode';
import type {
  CommitFromWebview,
  CommitHistoryItem,
  CommitOptions,
  CommitPartialRecord,
  CommitRepoSummary,
  CommitSelectionSummary,
  CommitToWebview,
  CommitViewPersistedState,
  DiffCommitSelectionState,
  DiffCommitSelectionUpdate,
  LastCommitInfo,
  WorkingChangeStatus,
  WorkingFileChange,
} from '../types';
import {
  addToGitignore,
  commitSelectedFiles,
  getCommitMessageHistory,
  getCommitSnapshot,
  resolveGitDir,
  rollbackFiles,
  stashFiles,
} from '../git/commit';
import { GitCliService, type IGitService } from '../git/gitService';
import {
  beginDiffOpen,
  closeOtherDiffTabs,
  isLatestDiffOpen,
  type DiffNavigator,
  type DiffOpenOptions,
  type OpenedDiffInfo,
} from '../provider/diffNavigator';
import {
  buildSnapshotUri,
  EMPTY_TREE_REF,
  GitContentProvider,
} from '../provider/gitContentProvider';
import { buildCommitHtml } from './commitHtml';
import type { IdeaDiffPanel } from '../panel/ideaDiffPanel';

export { buildSnapshotUri };

const REFRESH_DEBOUNCE_MS = 500;
/** 按仓库保存 Commit 视图选项与勾选状态，重启 VS Code 后仍能恢复（如按目录分组） */
const PERSISTED_STATE_KEY = 'gitJetLog.commitViewStateByRepo';

/** 部分提交只支持修改 / 新增文件，删除、重命名、复制与未解决冲突文件必须整文件处理。 */
function supportsPartialCommit(status: WorkingChangeStatus, xy?: string): boolean {
  if (status === 'D' || status === 'R' || status === 'C' || status === 'U') return false;
  if (xy && ['AU', 'UD', 'UA', 'DU', 'AA', 'UU', 'DD'].includes(xy)) return false;
  return true;
}

/** 统一路径写法：兼容 Git 正斜杠输出、VS Code fsPath 反斜杠与 Windows 盘符大小写。 */
function normalizeFsPath(fsPath: string): string {
  const resolved = path.resolve(fsPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 路径是否位于指定目录（包含目录本身）内。 */
function isPathWithin(fsPath: string, root: string): boolean {
  const target = normalizeFsPath(fsPath);
  const base = normalizeFsPath(root);
  return target === base || target.startsWith(base + path.sep);
}

/** 比较仓库根路径：兼容 Git 输出的正斜杠路径与 VS Code 文件系统路径的写法差异。 */
function sameRepoRoot(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false;
  return normalizeFsPath(left) === normalizeFsPath(right);
}

/** 是否为仓库内 .git 元数据路径（由仓库元数据 watcher 负责，避免重复触发刷新）。 */
function isGitMetadataPath(fsPath: string, repoRoot: string): boolean {
  if (!isPathWithin(fsPath, repoRoot)) return false;
  const rel = path.relative(normalizeFsPath(repoRoot), normalizeFsPath(fsPath));
  if (!rel || rel.startsWith('..')) return false;
  return rel.split(/[\\/]+/).includes('.git');
}

/**
 * 左侧活动栏「Git Commit」视图提供者（复刻 IntelliJ IDEA Commit 工具窗口）。
 *
 * 低资源策略：
 * - `retainContextWhenHidden: false`：切走侧边栏后 Webview 上下文立即释放，
 *   输入中的提交信息与勾选覆盖状态保留在扩展侧轻量 Map 中，切回瞬间还原；
 * - 所有文件监听与定时防抖仅在视图可见时触发，隐藏期间零 git 调用；
 * - IDEA 只读 Diff 与原生可编辑 Diff 共用版本读取和文件导航。
 */
export class GitCommitViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewId = 'gitJetLog.commitView';

  private view: vscode.WebviewView | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  private viewDisposables: vscode.Disposable[] = [];
  private repoWatcherDisposables: vscode.Disposable[] = [];
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;

  private repos: Array<{ root: string; name: string }> = [];
  private reposLoaded = false;
  private activeRoot = '';
  private activeGitDir: string | undefined;
  private git: IGitService | undefined;
  private currentSummary: CommitRepoSummary | null = null;
  private currentChanges: WorkingFileChange[] = [];
  private orderedChangesCache: WorkingFileChange[] = [];
  private orderedIndexByPath = new Map<string, number>();
  private diffTabIndex: Map<string, number> | undefined;
  private lastCommit: LastCommitInfo | null = null;
  private currentDiffPath: string | undefined;
  private refreshSeq = 0;
  private watcherSeq = 0;
  private disposed = false;

  /** 按仓库保存轻量草稿与勾选覆盖，切换侧边栏或仓库不丢失 */
  private readonly stateByRepo = new Map<string, CommitViewPersistedState>();
  /** 按仓库、按文件缓存对比页中按代码块 / 行勾选的结果，供 Commit 按钮部分提交 */
  private readonly partialByRepo = new Map<string, Map<string, CommitPartialRecord>>();
  private persistedLoaded = false;
  /** 本次会话中成功提交过的消息，置顶合并进提交消息历史 */
  private readonly sessionHistory: CommitHistoryItem[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly contentProvider: GitContentProvider,
    private readonly output: vscode.OutputChannel,
    private readonly onDidMutateRepo?: (repoRoot: string) => void,
    private readonly createGitService: (root: string) => IGitService = (root) =>
      new GitCliService(root),
    private readonly diffNavigator?: DiffNavigator,
    private readonly ideaDiff?: IdeaDiffPanel,
    private readonly memento?: vscode.Memento,
  ) {
    this.registerWorkspaceListeners();
    this.diffNavigator?.registerSource({
      id: 'commit',
      getRepositoryRoot: () => this.activeRoot,
      getCurrentDiff: () => this.getCurrentDiffInfo(),
      syncFromTab: (original, modified) => this.syncDiffFromTab(original, modified),
      openAdjacentDiff: (delta, options) => this.openAdjacentDiff(delta, options),
    });
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.disposeViewListeners();
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.extensionUri, 'media'),
        vscode.Uri.joinPath(this.extensionUri, 'dist'),
      ],
    };

    webviewView.webview.html = buildCommitHtml(webviewView.webview, this.extensionUri);

    webviewView.webview.onDidReceiveMessage(
      (msg: CommitFromWebview) => {
        void this.handleMessage(msg);
      },
      null,
      this.viewDisposables,
    );

    webviewView.onDidChangeVisibility(
      () => {
        if (webviewView.visible) {
          if (this.activeRoot && this.repoWatcherDisposables.length === 0) {
            this.bindActiveRepo(this.activeRoot);
          }
          this.scheduleRefresh();
        }
      },
      null,
      this.viewDisposables,
    );

    webviewView.onDidDispose(
      () => {
        if (this.view === webviewView) {
          this.view = undefined;
          this.disposeViewListeners();
          this.disposeRepoWatcher();
        }
      },
      null,
      this.viewDisposables,
    );
  }

  private disposeViewListeners(): void {
    for (const d of this.viewDisposables) d.dispose();
    this.viewDisposables = [];
  }

  /** 外部（例如 Git Log 执行检出/拉取/合并）变更仓库后同步刷新 */
  refreshIfVisible(repoRoot?: string): void {
    if (!this.view?.visible) return;
    if (repoRoot && this.activeRoot && !sameRepoRoot(repoRoot, this.activeRoot)) {
      return;
    }
    this.scheduleRefresh();
  }

  private isPathInActiveRepo(fsPath: string | undefined): boolean {
    if (!fsPath || !this.activeRoot) return true;
    return isPathWithin(fsPath, this.activeRoot);
  }

  private registerWorkspaceListeners(): void {
    this.disposables.push(
      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (this.isPathInActiveRepo(doc?.uri?.fsPath)) this.scheduleRefresh();
      }),
      vscode.workspace.onDidCreateFiles((e) => {
        if (!e?.files || e.files.some((u) => this.isPathInActiveRepo(u?.fsPath))) this.scheduleRefresh();
      }),
      vscode.workspace.onDidDeleteFiles((e) => {
        if (!e?.files || e.files.some((u) => this.isPathInActiveRepo(u?.fsPath))) this.scheduleRefresh();
      }),
      vscode.workspace.onDidRenameFiles((e) => {
        if (
          !e?.files ||
          e.files.some((f) => this.isPathInActiveRepo(f?.oldUri?.fsPath) || this.isPathInActiveRepo(f?.newUri?.fsPath))
        ) {
          this.scheduleRefresh();
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.repos = [];
        this.reposLoaded = false;
        this.scheduleRefresh();
      }),
    );
  }

  private async handleMessage(msg: CommitFromWebview): Promise<void> {
    switch (msg.type) {
      case 'ready':
      case 'refresh':
        await this.refresh();
        return;

      case 'selectRepo':
        if (msg.root && msg.root !== this.activeRoot) {
          this.activeRoot = msg.root;
          this.bindActiveRepo(msg.root);
          await this.refresh();
        }
        return;

      case 'syncState':
        if (this.activeRoot) {
          this.loadPersistedStates();
          const current = this.getPersistedState(this.activeRoot);
          const next: CommitViewPersistedState = {
            ...msg.state,
            // 勾选状态由 setFileSelection 与对比页同步权威维护，避免延迟到达的草稿同步覆盖较新的选择
            uncheckedChanges: [...current.uncheckedChanges],
            checkedUnversioned: [...current.checkedUnversioned],
          };
          this.stateByRepo.set(this.activeRoot, next);
          this.savePersistedStates();
        }
        return;

      case 'setFileSelection':
        this.setFileSelection(msg.paths, msg.included);
        return;

      case 'openDiff':
        await this.openDiff(msg.file, msg.oldPath, msg.status, msg.unversioned);
        return;

      case 'openSource':
        await this.openSource(msg.file);
        return;

      case 'commit':
        await this.handleCommit(msg.paths, msg.message, msg.options);
        return;

      case 'rollback':
        await this.handleRollback(msg.paths, false);
        return;

      case 'deleteUnversioned':
        await this.handleRollback(msg.paths, true);
        return;

      case 'stash':
        await this.handleStash(msg.paths);
        return;

      case 'addToGitignore':
        await this.handleAddToGitignore(msg.paths);
        return;

      case 'requestHistory':
        await this.sendHistory();
        return;
    }
  }

  async refresh(): Promise<void> {
    const token = ++this.refreshSeq;

    try {
      await this.ensureActiveRepo();
      if (token !== this.refreshSeq) return;

      if (!this.git || !this.activeRoot) {
        this.currentSummary = null;
        this.currentChanges = [];
        this.lastCommit = null;
        this.rebuildChangeIndexes();
        this.updateBadge();
        this.post({
          type: 'state',
          repos: [],
          repo: null,
          changes: [],
          lastCommit: null,
          persisted: this.defaultPersistedState(),
          partial: {},
        });
        return;
      }

      const { summary, changes, lastCommit } = await getCommitSnapshot(this.git, this.activeGitDir);
      if (token !== this.refreshSeq) return;

      this.currentSummary = summary;
      this.currentChanges = changes;
      this.lastCommit = lastCommit;
      this.rebuildChangeIndexes();

      const persisted = this.prunePersistedState(this.activeRoot, changes);
      this.updateBadge();

      this.post({
        type: 'state',
        repos: this.repos,
        repo: summary,
        changes,
        lastCommit,
        persisted,
        partial: this.partialSummariesFor(this.activeRoot),
      });
    } catch (err) {
      if (token !== this.refreshSeq) return;
      const text = err instanceof Error ? err.message : String(err);
      this.output.appendLine(`[Commit] 刷新失败：${text}`);
      this.post({ type: 'notice', kind: 'error', text: `读取状态失败：${text}` });
    }
  }

  private async ensureActiveRepo(): Promise<void> {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) {
      this.repos = [];
      this.reposLoaded = true;
      this.activeRoot = '';
      this.activeGitDir = undefined;
      this.git = undefined;
      this.disposeRepoWatcher();
      return;
    }

    if (!this.reposLoaded) {
      const resolved = await Promise.all(folders.map((folder) => this.resolveGitRoot(folder.uri.fsPath)));
      const found: Array<{ root: string; name: string }> = [];
      for (const root of resolved) {
        if (root && !found.some((r) => r.root === root)) {
          found.push({ root, name: path.basename(root) });
        }
      }
      this.repos = found;
      this.reposLoaded = true;
    }

    if (this.repos.length === 0) {
      this.activeRoot = '';
      this.activeGitDir = undefined;
      this.git = undefined;
      this.disposeRepoWatcher();
      return;
    }

    if (this.activeRoot && this.repos.some((r) => r.root === this.activeRoot)) {
      if (!this.git) this.bindActiveRepo(this.activeRoot);
      return;
    }

    // 优先绑定当前活跃编辑器所在的仓库
    const activeDocPath = vscode.window.activeTextEditor?.document.uri.fsPath;
    const matched = activeDocPath
      ? this.repos.find((r) => isPathWithin(activeDocPath, r.root))
      : undefined;

    this.activeRoot = matched?.root ?? this.repos[0].root;
    this.bindActiveRepo(this.activeRoot);
  }

  private bindActiveRepo(repoRoot: string): void {
    const git = this.createGitService(repoRoot);
    this.git = git;
    this.activeGitDir = undefined;
    this.disposeRepoWatcher();

    const seq = ++this.watcherSeq;
    const schedule = (): void => this.scheduleRefresh();

    // 工作区文件发生改动（包含构建产物、外部工具直接写盘等不触发保存事件的场景）时刷新；
    // 忽略 .git 元数据，由下面的仓库 watcher 负责，避免重复触发。
    const worktreeWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(repoRoot, '**/*'),
    );
    const onWorktreeEvent = (uri?: vscode.Uri): void => {
      if (uri?.fsPath && (!this.isPathInActiveRepo(uri.fsPath) || isGitMetadataPath(uri.fsPath, repoRoot))) {
        return;
      }
      schedule();
    };
    this.repoWatcherDisposables = [
      worktreeWatcher,
      worktreeWatcher.onDidChange(onWorktreeEvent),
      worktreeWatcher.onDidCreate(onWorktreeEvent),
      worktreeWatcher.onDidDelete(onWorktreeEvent),
    ];

    // 使用实际 git dir（同时兼容 worktree 与 submodule），只监听轻量元数据
    void resolveGitDir(git).then((gitDir) => {
      if (this.disposed || seq !== this.watcherSeq || !sameRepoRoot(this.activeRoot, repoRoot)) return;
      this.activeGitDir = gitDir;
      const base = gitDir || path.join(repoRoot, '.git');
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(base, '{HEAD,index,MERGE_HEAD,refs/**}'),
      );
      this.repoWatcherDisposables.push(
        watcher,
        watcher.onDidChange(schedule),
        watcher.onDidCreate(schedule),
        watcher.onDidDelete(schedule),
      );
    });
  }

  private disposeRepoWatcher(): void {
    this.watcherSeq++;
    for (const d of this.repoWatcherDisposables) d.dispose();
    this.repoWatcherDisposables = [];
  }

  private async resolveGitRoot(cwd: string): Promise<string | undefined> {
    try {
      const out = await this.createGitService(cwd).run(['rev-parse', '--show-toplevel']);
      return out.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  private defaultPersistedState(): CommitViewPersistedState {
    const doubleClick = vscode.workspace
      .getConfiguration('gitJetLog')
      .get<'diff' | 'source'>('commitDoubleClickAction', 'diff');
    return {
      message: '',
      amend: false,
      signoff: false,
      author: '',
      runHooks: true,
      clearAfterCommit: true,
      groupByDirectory: false,
      singleClickDiff: true,
      doubleClickAction: doubleClick,
      uncheckedChanges: [],
      checkedUnversioned: [],
    };
  }

  private loadPersistedStates(): void {
    if (this.persistedLoaded) return;
    this.persistedLoaded = true;
    if (!this.memento) return;
    const saved = this.memento.get<Record<string, Partial<CommitViewPersistedState>>>(PERSISTED_STATE_KEY);
    if (!saved || typeof saved !== 'object') return;
    for (const [root, raw] of Object.entries(saved)) {
      const state = this.normalizePersistedState(raw);
      if (state) this.stateByRepo.set(root, state);
    }
  }

  private normalizePersistedState(raw: unknown): CommitViewPersistedState | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const input = raw as Partial<CommitViewPersistedState>;
    const base = this.defaultPersistedState();
    const bool = (value: unknown, fallback: boolean): boolean =>
      typeof value === 'boolean' ? value : fallback;
    const strings = (value: unknown): string[] =>
      Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
    return {
      message: typeof input.message === 'string' ? input.message : base.message,
      amend: bool(input.amend, base.amend),
      signoff: bool(input.signoff, base.signoff),
      author: typeof input.author === 'string' ? input.author : base.author,
      runHooks: bool(input.runHooks, base.runHooks),
      clearAfterCommit: bool(input.clearAfterCommit, base.clearAfterCommit),
      groupByDirectory: bool(input.groupByDirectory, base.groupByDirectory),
      singleClickDiff: bool(input.singleClickDiff, base.singleClickDiff),
      doubleClickAction:
        input.doubleClickAction === 'diff' || input.doubleClickAction === 'source'
          ? input.doubleClickAction
          : base.doubleClickAction,
      uncheckedChanges: strings(input.uncheckedChanges),
      checkedUnversioned: strings(input.checkedUnversioned),
    };
  }

  private savePersistedStates(): void {
    if (!this.memento) return;
    const snapshot: Record<string, CommitViewPersistedState> = {};
    for (const [root, state] of this.stateByRepo) snapshot[root] = { ...state };
    void this.memento.update(PERSISTED_STATE_KEY, snapshot).then(undefined, () => undefined);
  }

  private getPersistedState(repoRoot: string): CommitViewPersistedState {
    this.loadPersistedStates();
    let state = this.stateByRepo.get(repoRoot);
    if (!state) {
      state = this.defaultPersistedState();
      this.stateByRepo.set(repoRoot, state);
    }
    return state;
  }

  /** 清理已经提交或还原的文件路径，避免旧路径残留影响后续同名变更 */
  private prunePersistedState(
    repoRoot: string,
    changes: WorkingFileChange[],
  ): CommitViewPersistedState {
    const state = this.getPersistedState(repoRoot);
    const trackedPaths = new Set(changes.filter((c) => !c.unversioned).map((c) => c.path));
    const unversionedPaths = new Set(changes.filter((c) => c.unversioned).map((c) => c.path));

    state.uncheckedChanges = state.uncheckedChanges.filter((p) => trackedPaths.has(p));
    state.checkedUnversioned = state.checkedUnversioned.filter((p) => unversionedPaths.has(p));

    const partial = this.partialByRepo.get(repoRoot);
    if (partial) {
      const changeByPath = new Map(changes.map((change) => [change.path, change]));
      for (const filePath of [...partial.keys()]) {
        const item = changeByPath.get(filePath);
        if (!item || !supportsPartialCommit(item.status, item.xy)) {
          partial.delete(filePath);
          continue;
        }
        // 部分勾选的文件在 Commit 视图中属于已选中，需要保持与持久化勾选状态一致
        this.setPathIncluded(state, filePath, item.unversioned, true);
      }
    }
    this.savePersistedStates();
    return { ...state };
  }

  private getPartialMap(repoRoot: string): Map<string, CommitPartialRecord> {
    let map = this.partialByRepo.get(repoRoot);
    if (!map) {
      map = new Map();
      this.partialByRepo.set(repoRoot, map);
    }
    return map;
  }

  private partialSummariesFor(repoRoot: string): Record<string, CommitSelectionSummary> {
    const summaries: Record<string, CommitSelectionSummary> = {};
    const map = this.partialByRepo.get(repoRoot);
    if (map) {
      for (const [filePath, record] of map) summaries[filePath] = { ...record.summary };
    }
    return summaries;
  }

  private isPathIncluded(state: CommitViewPersistedState, filePath: string, unversioned: boolean): boolean {
    return unversioned ? state.checkedUnversioned.includes(filePath) : !state.uncheckedChanges.includes(filePath);
  }

  private setPathIncluded(state: CommitViewPersistedState, filePath: string, unversioned: boolean, included: boolean): void {
    if (unversioned) {
      if (included) {
        if (!state.checkedUnversioned.includes(filePath)) state.checkedUnversioned.push(filePath);
      } else {
        state.checkedUnversioned = state.checkedUnversioned.filter((p) => p !== filePath);
      }
    } else if (included) {
      state.uncheckedChanges = state.uncheckedChanges.filter((p) => p !== filePath);
    } else if (!state.uncheckedChanges.includes(filePath)) {
      state.uncheckedChanges.push(filePath);
    }
  }

  /** 对比页勾选变化：同步文件级勾选状态和部分提交内容，并即时更新 Commit 视图。 */
  applyDiffSelection(update: DiffCommitSelectionUpdate): void {
    if (this.disposed) return;
    const repoRoot = sameRepoRoot(update.repoRoot, this.activeRoot) ? this.activeRoot! : update.repoRoot;
    const state = this.getPersistedState(repoRoot);
    const partial = this.getPartialMap(repoRoot);
    if (update.state === 'partial') {
      if (!update.selections || !update.summary || typeof update.text !== 'string') return;
      partial.set(update.filePath, {
        selections: update.selections.map((entry) => entry === null ? null : [...entry]),
        summary: { ...update.summary },
        text: update.text,
      });
      this.setPathIncluded(state, update.filePath, update.unversioned, true);
    } else {
      partial.delete(update.filePath);
      this.setPathIncluded(state, update.filePath, update.unversioned, update.state === 'checked');
    }
    this.savePersistedStates();
    if (sameRepoRoot(repoRoot, this.activeRoot)) {
      this.post({
        type: 'fileSelection',
        file: update.filePath,
        state: update.state,
        summary: update.state === 'partial' ? { ...update.summary! } : undefined,
      });
    }
  }

  /** Commit 视图切换了文件 / 分组复选框：清空这些文件的部分勾选并同步到已打开的对比页。 */
  private setFileSelection(paths: string[], included: boolean): void {
    if (!this.activeRoot) return;
    const state = this.getPersistedState(this.activeRoot);
    const partial = this.partialByRepo.get(this.activeRoot);
    const byPath = new Map(this.currentChanges.map((change) => [change.path, change]));
    for (const path of paths) {
      if (typeof path !== 'string' || !path) continue;
      const item = byPath.get(path);
      const unversioned = item ? item.unversioned : state.checkedUnversioned.includes(path);
      partial?.delete(path);
      this.setPathIncluded(state, path, unversioned, included);
      this.ideaDiff?.setCommitSelection(this.activeRoot, path, {
        state: included ? 'checked' : 'unchecked',
      });
    }
    this.savePersistedStates();
  }

  private getInitialDiffSelection(filePath: string, unversioned: boolean): DiffCommitSelectionState {
    const partial = this.partialByRepo.get(this.activeRoot)?.get(filePath);
    if (partial) {
      return {
        state: 'partial',
        selections: partial.selections.map((entry) => entry === null ? null : [...entry]),
      };
    }
    const state = this.getPersistedState(this.activeRoot);
    return { state: this.isPathIncluded(state, filePath, unversioned) ? 'checked' : 'unchecked' };
  }

  /**
   * 用 VS Code 原生 Diff 编辑器打开工作区对比。
   * 左侧使用已解析的 HEAD SHA（不可变，缓存安全），右侧使用真实工作区 file URI，支持在 Diff 中直接编辑。
   */
  private async openDiff(
    filePath: string,
    oldPath: string | undefined,
    status: WorkingChangeStatus,
    unversioned: boolean,
    revealFirst = true,
    options?: DiffOpenOptions,
  ): Promise<OpenedDiffInfo | undefined> {
    if (!this.git || !this.activeRoot) return undefined;
    this.contentProvider.bind(this.git);

    const { leftUri, rightUri, isAdded } = this.buildDiffUris(filePath, oldPath, status, unversioned);
    const baseName = path.posix.basename(filePath);
    const title = isAdded
      ? `${baseName} (Working Tree — New)`
      : status === 'D'
        ? `${baseName} (HEAD ↔ Deleted)`
        : `${baseName} (HEAD ↔ Working Tree)`;

    const openToken = beginDiffOpen();
    this.currentDiffPath = filePath;
    const ordered = this.orderedChangesCache;
    const index = this.orderedIndexByPath.get(filePath) ?? -1;
    const info: OpenedDiffInfo = {
      leftUri,
      rightUri,
      filePath,
      index: index >= 0 ? index : 0,
      total: Math.max(ordered.length, 1),
    };
    const canPartialCommit = supportsPartialCommit(status);
    const selection = canPartialCommit ? this.getInitialDiffSelection(filePath, unversioned) : undefined;
    const custom = !options?.native && await this.ideaDiff?.open({ info, source: 'commit', git: this.git,
      title, token: openToken, edge: options?.edge,
      partialCommit: canPartialCommit ? { filePath, status, unversioned, selection } : undefined });
    if (custom) info.custom = true;
    if (!custom) {
      await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, title, { preview: true });
      if (this.disposed || !isLatestDiffOpen(openToken)) return undefined;
      await closeOtherDiffTabs(leftUri, rightUri, openToken);
    }
    if (this.disposed || !isLatestDiffOpen(openToken)) return undefined;
    this.diffNavigator?.notifyDiffOpened('commit');
    if (revealFirst && !custom && this.diffNavigator) {
      await this.diffNavigator.revealOpenedDiff(info, 'first');
    }
    return info;
  }

  private buildDiffUris(
    filePath: string,
    oldPath: string | undefined,
    status: WorkingChangeStatus,
    unversioned: boolean,
  ): { leftUri: vscode.Uri; rightUri: vscode.Uri; isAdded: boolean } {
    const headSha = this.lastCommit?.hash || EMPTY_TREE_REF;
    const isAdded = unversioned || status === 'A' || !this.currentSummary?.hasHead;
    const leftRef = isAdded ? EMPTY_TREE_REF : headSha;
    const leftPath = status === 'R' && oldPath ? oldPath : filePath;

    const leftUri = buildSnapshotUri(leftPath, leftRef);
    const rightUri =
      status === 'D'
        ? buildSnapshotUri(filePath, EMPTY_TREE_REF)
        : vscode.Uri.file(path.join(this.activeRoot, ...filePath.split('/')));

    return { leftUri, rightUri, isAdded };
  }

  /** 按 Commit 视图展示顺序重算缓存：已跟踪更改在前，未跟踪文件在后；Diff Tab 索引按需懒构建 */
  private rebuildChangeIndexes(): void {
    const tracked: WorkingFileChange[] = [];
    const unversioned: WorkingFileChange[] = [];
    for (const c of this.currentChanges) {
      if (c.unversioned) unversioned.push(c);
      else tracked.push(c);
    }
    const ordered = [...tracked, ...unversioned];
    this.orderedChangesCache = ordered;
    this.orderedIndexByPath.clear();
    this.diffTabIndex = undefined;
    for (let i = 0; i < ordered.length; i++) {
      this.orderedIndexByPath.set(ordered[i].path, i);
    }
  }

  private ensureDiffTabIndex(): Map<string, number> {
    if (this.diffTabIndex) return this.diffTabIndex;
    const index = new Map<string, number>();
    if (this.activeRoot) {
      for (let i = 0; i < this.orderedChangesCache.length; i++) {
        const item = this.orderedChangesCache[i];
        const { leftUri, rightUri } = this.buildDiffUris(item.path, item.oldPath, item.status, item.unversioned);
        index.set(`${leftUri.toString()}\0${rightUri.toString()}`, i);
      }
    }
    this.diffTabIndex = index;
    return index;
  }

  private getCurrentDiffInfo(): OpenedDiffInfo | undefined {
    if (!this.activeRoot || !this.currentDiffPath) return undefined;
    const ordered = this.orderedChangesCache;
    const idx = this.orderedIndexByPath.get(this.currentDiffPath);
    if (idx === undefined) return undefined;
    const item = ordered[idx];
    const { leftUri, rightUri } = this.buildDiffUris(item.path, item.oldPath, item.status, item.unversioned);
    return { leftUri, rightUri, filePath: item.path, index: idx, total: ordered.length };
  }

  private syncDiffFromTab(original: vscode.Uri, modified: vscode.Uri): OpenedDiffInfo | undefined {
    if (!this.activeRoot || this.orderedChangesCache.length === 0) return undefined;
    const idx = this.ensureDiffTabIndex().get(`${original.toString()}\0${modified.toString()}`);
    if (idx === undefined) return undefined;

    const item = this.orderedChangesCache[idx];
    if (this.currentDiffPath !== item.path) {
      this.currentDiffPath = item.path;
      this.post({ type: 'selectFile', file: item.path });
    }
    const { leftUri, rightUri } = this.buildDiffUris(item.path, item.oldPath, item.status, item.unversioned);
    return { leftUri, rightUri, filePath: item.path, index: idx, total: this.orderedChangesCache.length };
  }

  private async openAdjacentDiff(delta: -1 | 1, options?: DiffOpenOptions): Promise<OpenedDiffInfo | undefined> {
    const ordered = this.orderedChangesCache;
    if (ordered.length === 0) return undefined;
    const currentIdx = this.currentDiffPath
      ? (this.orderedIndexByPath.get(this.currentDiffPath) ?? -1)
      : -1;
    const nextIdx =
      currentIdx < 0
        ? delta > 0
          ? 0
          : ordered.length - 1
        : (currentIdx + delta + ordered.length) % ordered.length;
    const target = ordered[nextIdx];
    this.post({ type: 'selectFile', file: target.path });
    return this.openDiff(target.path, target.oldPath, target.status, target.unversioned, false, options);
  }

  private async openSource(filePath: string): Promise<void> {
    if (!this.activeRoot) return;
    const uri = vscode.Uri.file(path.join(this.activeRoot, ...filePath.split('/')));
    try {
      const doc = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(doc, { preview: false });
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      this.post({ type: 'notice', kind: 'error', text: `无法打开文件：${text}` });
    }
  }

  private async handleCommit(
    paths: string[],
    message: string,
    options: CommitOptions,
  ): Promise<void> {
    if (!this.git || !this.activeRoot) return;

    const persisted = this.getPersistedState(this.activeRoot);
    const actionLabel = options.push
      ? options.amend
        ? '正在 Amend 并推送…'
        : '正在提交并推送…'
      : options.amend
        ? '正在 Amend 提交…'
        : '正在提交…';

    this.post({ type: 'busy', busy: true, label: actionLabel });

    const partialMap = this.activeRoot ? this.partialByRepo.get(this.activeRoot) : undefined;
    const selections = paths.map((filePath) => {
      const partial = partialMap?.get(filePath);
      return partial ? { path: filePath, partialText: partial.text } : { path: filePath };
    });

    try {
      const result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: `IDEA Git: ${actionLabel}` },
        () => commitSelectedFiles(this.git!, selections, message, options),
      );

      this.output.appendLine(
        `[Commit] ${options.amend ? 'amend' : 'commit'} ${result.shortHash}: ${message.split('\n')[0]}`,
      );

      // 记录到会话提交消息历史
      this.recordSessionHistory(result.hash, result.shortHash, message);

      if (persisted.clearAfterCommit) {
        persisted.message = '';
      }
      persisted.amend = false;
      if (partialMap && paths.length > 0) {
        for (const filePath of paths) partialMap.delete(filePath);
      }
      this.ideaDiff?.notifyRepoCommitted(this.activeRoot);

      if (options.push && result.pushError) {
        this.output.appendLine(`[Commit] 推送失败：${result.pushError}`);
        this.post({
          type: 'commitResult',
          ok: true,
          hash: result.hash,
          pushed: false,
          clearMessage: persisted.clearAfterCommit,
          message: `已提交 ${result.shortHash}，但推送失败：${result.pushError}`,
        });
        void vscode.window.showWarningMessage(
          `Git Commit：已提交 ${result.shortHash}，但推送失败：${result.pushError}`,
        );
      } else {
        const doneText = options.push
          ? `已提交并推送 ${result.shortHash}`
          : `已提交 ${result.shortHash}`;
        this.post({
          type: 'commitResult',
          ok: true,
          hash: result.hash,
          pushed: result.pushed,
          clearMessage: persisted.clearAfterCommit,
          message: doneText,
        });
        void vscode.window.setStatusBarMessage(`Git Commit: ${doneText}`, 4000);
      }

      this.onDidMutateRepo?.(this.activeRoot);
      await this.refresh();
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      this.output.appendLine(`[Commit] 提交失败：${text}`);
      this.post({ type: 'commitResult', ok: false, message: `提交失败：${text}` });
    }
  }

  private async handleRollback(paths: string[], forceDeleteUnversioned: boolean): Promise<void> {
    if (!this.git || !this.activeRoot || paths.length === 0) return;

    const byPath = new Map(this.currentChanges.map((c) => [c.path, c]));
    const targetItems = paths.map((p) => byPath.get(p)).filter((x): x is WorkingFileChange => !!x);
    if (targetItems.length === 0) return;

    const hasUnversionedOrAdded = targetItems.some((c) => c.unversioned || c.xy[0] === 'A');
    let deleteUnversioned = forceDeleteUnversioned;

    if (forceDeleteUnversioned) {
      const ok = await vscode.window.showWarningMessage(
        `确认永久删除选中的 ${targetItems.length} 个未跟踪文件？该操作不可撤销。`,
        { modal: true },
        '删除',
      );
      if (ok !== '删除') return;
    } else if (hasUnversionedOrAdded) {
      const choice = await vscode.window.showWarningMessage(
        `确认回滚选中的 ${targetItems.length} 个文件？其中包含新增/未跟踪文件。`,
        { modal: true },
        '回滚并删除新增文件',
        '仅回滚已跟踪文件',
      );
      if (!choice) return;
      deleteUnversioned = choice === '回滚并删除新增文件';
    } else {
      const ok = await vscode.window.showWarningMessage(
        `确认回滚选中的 ${targetItems.length} 个文件的本地更改？未提交的修改将被丢弃。`,
        { modal: true },
        '回滚',
      );
      if (ok !== '回滚') return;
    }

    this.post({ type: 'busy', busy: true, label: '正在回滚…' });
    try {
      await rollbackFiles(this.git, paths, { deleteUnversioned });
      this.post({ type: 'busy', busy: false });
      this.post({ type: 'notice', kind: 'info', text: `已回滚 ${targetItems.length} 个文件` });
      this.onDidMutateRepo?.(this.activeRoot);
      await this.refresh();
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      this.post({ type: 'busy', busy: false });
      this.post({ type: 'notice', kind: 'error', text: `回滚失败：${text}` });
    }
  }

  private async handleStash(paths: string[]): Promise<void> {
    if (!this.git || !this.activeRoot) return;

    const scopeLabel =
      paths.length > 0 ? `选中的 ${paths.length} 个文件` : '全部本地更改';
    const message = await vscode.window.showInputBox({
      prompt: `储藏 ${scopeLabel}（留空使用默认说明）`,
      placeHolder: 'Stash message (optional)',
    });
    if (message === undefined) return;

    this.post({ type: 'busy', busy: true, label: '正在储藏更改…' });
    try {
      await stashFiles(this.git, paths, message);
      this.post({ type: 'busy', busy: false });
      this.post({ type: 'notice', kind: 'info', text: `已储藏${scopeLabel}` });
      this.onDidMutateRepo?.(this.activeRoot);
      await this.refresh();
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      this.post({ type: 'busy', busy: false });
      this.post({ type: 'notice', kind: 'error', text: `储藏失败：${text}` });
    }
  }

  private async handleAddToGitignore(paths: string[]): Promise<void> {
    if (!this.activeRoot || paths.length === 0) return;

    try {
      const added = await addToGitignore(this.activeRoot, paths);
      this.post({
        type: 'notice',
        kind: 'info',
        text: added > 0 ? `已将 ${added} 条路径加入 .gitignore` : '所选路径已在 .gitignore 中',
      });
      await this.refresh();
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      this.post({ type: 'notice', kind: 'error', text: `写入 .gitignore 失败：${text}` });
    }
  }

  private async sendHistory(): Promise<void> {
    if (!this.git) {
      this.post({ type: 'history', items: [] });
      return;
    }

    const gitHistory = await getCommitMessageHistory(this.git, 20);
    // 合并会话历史与 git log 历史并按完整消息去重
    const seen = new Set<string>();
    const merged: CommitHistoryItem[] = [];
    for (const item of [...this.sessionHistory, ...gitHistory]) {
      if (seen.has(item.message)) continue;
      seen.add(item.message);
      merged.push(item);
      if (merged.length >= 25) break;
    }
    this.post({ type: 'history', items: merged });
  }

  private recordSessionHistory(hash: string, shortHash: string, message: string): void {
    const trimmed = message.trim();
    if (!trimmed) return;
    const subject = trimmed.split(/\r?\n/)[0] ?? trimmed;
    const idx = this.sessionHistory.findIndex((x) => x.message === trimmed);
    if (idx >= 0) this.sessionHistory.splice(idx, 1);
    this.sessionHistory.unshift({
      hash,
      shortHash,
      subject,
      message: trimmed,
      date: new Date().toISOString(),
    });
    if (this.sessionHistory.length > 20) this.sessionHistory.length = 20;
  }

  private updateBadge(): void {
    if (!this.view) return;
    const trackedCount = this.currentChanges.filter((c) => !c.unversioned).length;
    const totalCount = this.currentChanges.length;
    const count = trackedCount > 0 ? trackedCount : totalCount;
    this.view.badge =
      count > 0
        ? {
            value: count,
            tooltip:
              trackedCount > 0
                ? `${trackedCount} 个已修改文件，${totalCount - trackedCount} 个未跟踪文件`
                : `${totalCount} 个未跟踪文件`,
          }
        : undefined;
  }

  private scheduleRefresh(): void {
    if (!this.view?.visible) return;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      void this.refresh();
    }, REFRESH_DEBOUNCE_MS);
  }

  private post(msg: CommitToWebview): void {
    if (!this.view) return;
    void this.view.webview.postMessage(msg).then(undefined, () => undefined);
  }

  dispose(): void {
    this.disposed = true;
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }
    this.disposeRepoWatcher();
    this.disposeViewListeners();
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
    this.view = undefined;
  }
}
