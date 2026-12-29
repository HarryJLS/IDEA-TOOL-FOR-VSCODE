import * as path from 'path';
import * as vscode from 'vscode';
import type {
  CommitCheckState,
  DiffCommitSelectionState,
  DiffEditorSettings,
  IdeaDiffData,
  IdeaDiffFromWebview,
  IdeaDiffToWebview,
} from '../diffTypes';
import { isPathMissingInRevision, type IGitService } from '../git/gitService';
import type { DiffCommitSelectionUpdate, WorkingChangeStatus } from '../types';
import { isLatestDiffOpen, type DiffNavigator, type DiffSourceId, type OpenedDiffInfo } from '../provider/diffNavigator';
import { decodeSnapshotPath, EMPTY_TREE_REF, GitContentProvider } from '../provider/gitContentProvider';
import { buildIdeaDiffHtml } from './ideaDiffHtml';
import { clearMonacoTokenRulesCache, loadMonacoTokenRules } from './vscodeTheme';

export interface IdeaDiffRequest {
  info: OpenedDiffInfo;
  source: DiffSourceId;
  git: IGitService;
  title: string;
  viewColumn?: vscode.ViewColumn;
  token: number;
  edge?: 'first' | 'last';
  /** 由 Commit 工具窗口打开、允许按代码块 / 单行提交时的文件信息 */
  partialCommit?: {
    filePath: string;
    status: WorkingChangeStatus;
    unversioned: boolean;
    /** 打开时 Commit 视图中该文件的勾选状态（整文件包含 / 部分包含 / 排除） */
    selection?: DiffCommitSelectionState;
  };
}

interface DiffPage {
  panel: vscode.WebviewPanel;
  request: IdeaDiffRequest;
  data?: IdeaDiffData;
  ready: boolean;
  disposed: boolean;
  subscriptions: vscode.Disposable[];
  loadSeq: number;
  pendingEdge?: 'first' | 'last';
  controller?: AbortController;
  refreshTimer?: ReturnType<typeof setTimeout>;
  stale: boolean;
  navigatingId?: number;
  notice?: string;
  /** 右侧直接编辑但尚未保存的草稿：仅保存在内存中，Webview 隐藏重建后可恢复 */
  draftText?: string;
}

const MAX_CONTENT_BYTES = 1_500_000;

/** 可复用的差异编辑器：左侧旧版本只读，右侧工作区文件可直接编辑保存。关闭时释放 Monaco / Worker，恢复时重发当前内容。 */
export class IdeaDiffPanel implements vscode.Disposable {
  static readonly viewType = 'gitJetLog.ideaDiff';
  private readonly pages = new Set<DiffPage>();
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly snapshots = new Map<string, string>();
  private snapshotBytes = 0;
  private latest: DiffPage | undefined;
  private disposed = false;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly navigator: DiffNavigator,
    private readonly output: vscode.OutputChannel,
    private readonly contentProvider?: GitContentProvider,
    private readonly onRepoCommitted?: (repoRoot: string) => void,
    private readonly onCommitSelectionChanged?: (update: DiffCommitSelectionUpdate) => void,
  ) {
    navigator.bindCustomHost(this);
    this.subscriptions.push(vscode.window.onDidChangeActiveColorTheme(() => {
      // 切换主题后重新读取主题文件，让已打开的差异页面跟随新的语法配色
      clearMonacoTokenRulesCache();
      void this.pushTheme();
    }));
    this.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
      if (!event.affectsConfiguration('editor')) return;
      for (const page of this.pages) {
        const settings = settingsFor(page.request);
        if (page.data) page.data.settings = settings;
        this.post(page, { type: 'settings', settings });
      }
    }));
    this.subscriptions.push(vscode.workspace.onDidChangeTextDocument(event => {
      if (!event.contentChanges.length) return;
      for (const page of this.pages) {
        if (page.request.info.rightUri.scheme === 'file'
          && event.document.uri.toString() === page.request.info.rightUri.toString()) {
          // 与页面当前文本一致（例如对比页自身保存触发的变更）无需回刷
          const documentText = typeof event.document.getText === 'function' ? event.document.getText() : undefined;
          if (documentText !== undefined && page.data && page.data.modified === documentText) continue;
          // 只刷新已存在的文档，不做文件轮询；包含未保存编辑。
          page.stale = true;
          clearTimeout(page.refreshTimer);
          page.controller?.abort();
          if (page.panel.visible) {
            page.refreshTimer = setTimeout(() => {
              page.refreshTimer = undefined;
              void this.load(page, page.request);
            }, 150);
          }
        }
      }
    }));
  }

  isActive(sourceId?: DiffSourceId): boolean {
    return [...this.pages].some(page => page.panel.active && (!sourceId || page.request.source === sourceId));
  }

  navigate(delta: -1 | 1): void {
    const page = [...this.pages].find(item => item.panel.active);
    if (page && page.navigatingId === undefined && !page.controller) this.post(page, { type: 'navigate', id: page.request.token, delta });
  }

  jumpToSource(): void {
    const page = [...this.pages].find(item => item.panel.active);
    if (!page) return;
    if (page.ready) {
      this.post(page, { type: 'jumpToSource', id: page.request.token });
    } else {
      void this.openSource(page, page.request, 'modified', 0).catch(error => {
        if (!page.disposed) this.notice(page, error);
      });
    }
  }

  reveal(info: OpenedDiffInfo, edge: 'first' | 'last'): boolean {
    const page = [...this.pages].find(item => item.panel.active && sameDiff(item.request.info, info));
    if (!page) return false;
    if (!page.data || !page.ready) page.pendingEdge = edge;
    else this.post(page, { type: 'reveal', id: page.request.token, edge });
    return true;
  }

  async open(request: IdeaDiffRequest): Promise<boolean> {
    if (this.disposed || vscode.workspace.getConfiguration('gitJetLog').get<string>('diffView', 'idea') !== 'idea') return false;
    if (!isLatestDiffOpen(request.token)) return true;
    const reuse = vscode.workspace.getConfiguration('gitJetLog').get<boolean>('reuseDiffTab', true);
    let page = [...this.pages].find(item => sameDiff(item.request.info, request.info)
      && item.request.git.root === request.git.root);
    if (!page && reuse && this.latest && !this.isPinned(this.latest)) page = this.latest;
    if (!page) page = this.create(request);
    this.latest = page;
    clearTimeout(page.refreshTimer);
    page.refreshTimer = undefined;
    page.controller?.abort();
    page.request = request;
    page.data = undefined;
    page.draftText = undefined;
    page.notice = undefined;
    page.pendingEdge = request.edge;
    page.stale = true;
    page.navigatingId = undefined;
    page.panel.title = request.title;
    page.panel.reveal(request.viewColumn);
    this.post(page, { type: 'loading', id: request.token, filePath: request.info.filePath });
    await this.load(page, request);
    return true;
  }

  private create(request: IdeaDiffRequest): DiffPage {
    const panel = vscode.window.createWebviewPanel(IdeaDiffPanel.viewType, request.title,
      request.viewColumn ?? vscode.ViewColumn.Active, {
        enableScripts: true,
        retainContextWhenHidden: false,
        localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media'), vscode.Uri.joinPath(this.extensionUri, 'dist')],
      });
    const page: DiffPage = { panel, request, ready: false, disposed: false, subscriptions: [], loadSeq: 0, stale: true };
    this.pages.add(page);
    page.subscriptions.push(
      panel.onDidDispose(() => {
        page.disposed = true;
        clearTimeout(page.refreshTimer);
        page.controller?.abort();
        this.pages.delete(page);
        if (this.latest === page) this.latest = undefined;
        for (const disposable of page.subscriptions) disposable.dispose();
      }),
      panel.onDidChangeViewState(event => {
        if (!event.webviewPanel.visible) {
          page.ready = false;
          clearTimeout(page.refreshTimer);
          page.refreshTimer = undefined;
          if (page.controller) { page.stale = true; page.controller.abort(); }
        }
        if (event.webviewPanel.active) this.latest = page;
      }),
      panel.webview.onDidReceiveMessage((message: IdeaDiffFromWebview) => {
        const request = page.request;
        void this.handleMessage(page, message).catch(error => {
          if (page.request === request) this.notice(page, error);
        });
      }),
    );
    panel.webview.html = buildIdeaDiffHtml(panel.webview, this.extensionUri);
    return page;
  }

  private async handleMessage(page: DiffPage, message: IdeaDiffFromWebview): Promise<void> {
    if (!message || page.disposed) return;
    if (message.type === 'ready') {
      page.ready = true;
      void this.pushTheme();
      this.post(page, { type: 'loading', id: page.request.token, filePath: page.request.info.filePath });
      if (page.controller && !page.controller.signal.aborted) return;
      if (page.stale) {
        if (page.data) this.sendContent(page);
        void this.load(page, page.request);
      } else if (page.data) this.sendContent(page);
      else if (page.notice) this.post(page, { type: 'notice', id: page.request.token, message: page.notice });
      return;
    }
    if (message.id !== page.request.token) return;
    const request = page.request;
    const { info, source } = request;
    switch (message.type) {
      case 'adjacent':
        if ((message.delta !== -1 && message.delta !== 1) || page.navigatingId !== undefined) return;
        if (page.stale || page.controller) {
          this.post(page, { type: 'notice', id: request.token, message: '文件正在刷新，请稍后重试。' });
          return;
        }
        page.navigatingId = request.token;
        try {
          if (!await this.navigator.openAdjacentCustomDiff(source, info, message.delta, request.git.root) && page.request === request) {
            this.post(page, { type: 'notice', id: request.token, message: '已到达当前列表边界，或列表已更新。' });
          }
        } finally {
          if (page.navigatingId === request.token) page.navigatingId = undefined;
        }
        break;
      case 'native':
        this.contentProvider?.bind(page.request.git);
        await vscode.commands.executeCommand('vscode.diff', info.leftUri, info.rightUri, page.request.title,
          { preview: true, viewColumn: page.panel.viewColumn });
        break;
      case 'source': {
        if (message.side !== 'original' && message.side !== 'modified') return;
        await this.openSource(page, request, message.side, message.line);
        break;
      }
      case 'error':
        this.output.appendLine(`IDEA Diff: ${String(message.message).slice(0, 500)}`);
        this.post(page, { type: 'notice', id: request.token, message: '差异页面加载失败，可点击「原生对比」继续查看。' });
        break;
      case 'selectionChanged':
        this.handleSelectionChanged(page, message);
        break;
      case 'save':
        await this.saveModified(page, message);
        break;
      case 'draft':
        this.handleDraft(page, message);
        break;
      case 'rendered':
        this.output.appendLine(`IDEA Diff: ${info.filePath} · ${message.changes} 个更改`);
        break;
    }
  }

  /** 接收对比页的勾选变化并转发给 Commit 视图，用于同步文件复选框与后续提交。 */
  private handleSelectionChanged(
    page: DiffPage,
    message: Extract<IdeaDiffFromWebview, { type: 'selectionChanged' }>,
  ): void {
    const request = page.request;
    const partial = request.partialCommit;
    if (request.source !== 'commit' || !partial) return;
    const state: CommitCheckState = message.state;
    if (state !== 'checked' && state !== 'partial' && state !== 'unchecked') return;
    if (state === 'partial' && (typeof message.text !== 'string' || !message.summary)) return;
    const selections = state === 'partial' && Array.isArray(message.selections)
      ? message.selections.map((entry) => entry === null ? null : [...entry])
      : undefined;
    const selection: DiffCommitSelectionState = state === 'partial'
      ? { state, selections }
      : { state };
    partial.selection = selection;
    if (page.data) page.data.commitSelection = selection;
    this.onCommitSelectionChanged?.({
      repoRoot: request.git.root,
      filePath: partial.filePath,
      unversioned: partial.unversioned,
      state,
      selections,
      summary: message.summary,
      text: state === 'partial' ? message.text : undefined,
    });
  }

  /** 缓存右侧未保存草稿：仅更新页面数据，不写入工作区文件，供 Webview 重建后恢复。 */
  private handleDraft(
    page: DiffPage,
    message: Extract<IdeaDiffFromWebview, { type: 'draft' }>,
  ): void {
    const request = page.request;
    if (request.info.rightUri.scheme !== 'file' || typeof message.text !== 'string') return;
    if (Buffer.byteLength(message.text) > MAX_CONTENT_BYTES) return;
    // 已还原为已保存内容：清除草稿
    const baseline = page.data?.savedModified ?? page.data?.modified;
    if (baseline !== undefined && message.text === baseline) {
      page.draftText = undefined;
      if (page.data) {
        page.data.modified = message.text;
        page.data.savedModified = undefined;
      }
      return;
    }
    if (page.data && page.draftText === undefined) {
      // 第一次出现草稿：记录已保存基线，恢复后仍能提示未保存
      page.data.savedModified = page.data.modified;
    }
    page.draftText = message.text;
    if (page.data) page.data.modified = message.text;
  }

  /** 保存对比页右侧直接编辑后的工作区文件；仅右侧为工作区文件时允许。 */
  private async saveModified(
    page: DiffPage,
    message: Extract<IdeaDiffFromWebview, { type: 'save' }>,
  ): Promise<void> {
    const request = page.request;
    const uri = request.info.rightUri;
    if (uri.scheme !== 'file') {
      this.post(page, { type: 'saveResult', id: request.token, ok: false, message: '仅工作区文件可在对比页中直接编辑。' });
      return;
    }
    const text = typeof message.text === 'string' ? message.text : '';
    if (Buffer.byteLength(text) > MAX_CONTENT_BYTES) {
      this.post(page, { type: 'saveResult', id: request.token, ok: false, message: '文件超过 1.5 MB 编辑上限，请使用原生对比。' });
      return;
    }
    const previousModified = page.data?.modified;
    // 保存完成前先按草稿处理：失败时保留未保存内容，成功后清除草稿标记
    if (page.data) {
      if (page.draftText === undefined && previousModified !== undefined) page.data.savedModified = previousModified;
      page.data.modified = text;
    }
    page.draftText = text;
    try {
      const uriText = uri.toString();
      const existing = vscode.workspace.textDocuments?.find(doc => doc.uri.toString() === uriText);
      const doc = existing ?? await vscode.workspace.openTextDocument(uri);
      if (page.disposed || page.request !== request) return;
      if (doc.getText() !== text) {
        const edit = new vscode.WorkspaceEdit();
        edit.replace(uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), text);
        const applied = await vscode.workspace.applyEdit(edit);
        if (!applied) throw new Error('无法应用编辑，请重试。');
      }
      if (doc.isDirty) {
        const saved = await doc.save();
        if (!saved) throw new Error('文件未能写入磁盘。');
      }
      page.draftText = undefined;
      if (page.data) {
        page.data.modified = text;
        page.data.savedModified = undefined;
      }
      this.post(page, { type: 'saveResult', id: request.token, ok: true });
    } catch (error) {
      if (page.disposed) return;
      const detail = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`IDEA Diff 保存失败：${detail}`);
      this.post(page, { type: 'saveResult', id: request.token, ok: false, message: `保存失败：${detail}` });
    }
  }

  /** Commit 视图切换了整文件勾选：把最新状态同步给当前打开的该文件对比页。 */
  setCommitSelection(repoRoot: string, filePath: string, selection: DiffCommitSelectionState): void {
    for (const page of this.pages) {
      if (page.disposed || page.request.source !== 'commit') continue;
      if (page.request.git.root !== repoRoot) continue;
      const partial = page.request.partialCommit;
      if (!partial || partial.filePath !== filePath) continue;
      const next: DiffCommitSelectionState = selection.state === 'partial'
        ? { state: 'partial', selections: selection.selections?.map((entry) => entry === null ? null : [...entry]) }
        : { state: selection.state };
      partial.selection = next;
      if (page.data) page.data.commitSelection = next;
      this.post(page, {
        type: 'commitSelection',
        id: page.request.token,
        state: next.state,
        selections: next.selections,
      });
    }
  }

  /** 仓库完成提交后关闭仍在显示的旧基线对比页上的勾选控件，避免继续基于旧 HEAD 选择。 */
  notifyRepoCommitted(repoRoot: string): void {
    for (const page of this.pages) {
      if (page.disposed || page.request.source !== 'commit') continue;
      if (page.request.git.root !== repoRoot) continue;
      if (page.data) page.data.canCommit = false;
      page.request.partialCommit = undefined;
      this.post(page, { type: 'committed', id: page.request.token });
    }
  }

  /** 优先跳转到工作区里的实际源文件（复刻 IDEA F4 行为）；文件已不在磁盘时回退到对应只读快照。 */
  private async openSource(page: DiffPage, request: IdeaDiffRequest, side: 'original' | 'modified', rawLine: number): Promise<void> {
    const { info, git } = request;
    const uri = await resolveSourceUri(info, git.root, side);
    if (page.disposed || page.request !== request) return;
    this.contentProvider?.bind(git);
    const doc = await vscode.workspace.openTextDocument(uri);
    if (page.disposed || page.request !== request) return;
    const line = Math.max(0, Math.min(doc.lineCount - 1, Math.floor(Number(rawLine) || 0)));
    await vscode.window.showTextDocument(doc, { selection: new vscode.Range(line, 0, line, 0), viewColumn: page.panel.viewColumn });
  }

  private async load(page: DiffPage, request: IdeaDiffRequest): Promise<void> {
    page.controller?.abort();
    const controller = new AbortController();
    page.controller = controller;
    const sequence = ++page.loadSeq;
    try {
      const [original, diskModified] = await Promise.all([
        this.read(request.info.leftUri, request.git, controller.signal), this.read(request.info.rightUri, request.git, controller.signal),
      ]);
      if (page.disposed || page.request !== request || sequence !== page.loadSeq || controller.signal.aborted) return;
      page.stale = false;
      page.notice = undefined;
      const hasDraft = page.draftText !== undefined;
      const modified = hasDraft ? page.draftText! : diskModified;
      const savedModified = hasDraft ? diskModified : undefined;
      if (page.data?.original === original
        && page.data.modified === modified
        && page.data.savedModified === savedModified) return;
      const key = `${request.git.root}\0${request.info.leftUri.toString()}\0${request.info.rightUri.toString()}`;
      page.data = {
        type: 'content', id: request.token, key, original, modified, savedModified,
        language: languageForFile(request.info.filePath), filePath: request.info.filePath,
        leftLabel: revisionLabel(request.info.leftUri), rightLabel: revisionLabel(request.info.rightUri),
        index: request.info.index, total: request.info.total, settings: settingsFor(request),
        canCommit: Boolean(request.partialCommit),
        editable: request.info.rightUri.scheme === 'file',
        commitSelection: request.partialCommit?.selection,
      };
      this.sendContent(page);
    } catch (error) {
      if (!page.disposed && page.request === request && sequence === page.loadSeq && !controller.signal.aborted) {
        page.stale = false;
        this.notice(page, error);
      }
    } finally {
      if (page.controller === controller) page.controller = undefined;
    }
  }

  private sendContent(page: DiffPage): void {
    if (!page.ready || page.disposed || !page.data) return;
    this.post(page, { ...page.data, edge: page.pendingEdge });
    page.pendingEdge = undefined;
  }

  /** 把当前 VS Code 主题的语法配色下发给所有已就绪的页面；读取失败时下发空规则回退到内置主题。 */
  private async pushTheme(): Promise<void> {
    const rules = await loadMonacoTokenRules();
    if (this.disposed) return;
    for (const page of this.pages) this.post(page, { type: 'theme', rules });
  }

  private async read(uri: vscode.Uri, git: IGitService, signal: AbortSignal): Promise<string> {
    let text: string;
    if (uri.scheme === 'file') {
      const existing = vscode.workspace.textDocuments?.find(doc => doc.uri.toString() === uri.toString());
      if (!existing && vscode.workspace.fs) {
        let stat: vscode.FileStat;
        try {
          stat = await vscode.workspace.fs.stat(uri);
        } catch (error) {
          // 工作区里这个文件已经不存在（被删除、或冲突后被移除）：右侧按空内容处理，显示成整文件删除
          if ((error as { code?: unknown } | undefined)?.code === 'FileNotFound') return '';
          throw error;
        }
        if (stat.size > MAX_CONTENT_BYTES) throw new Error('文件超过 1.5 MB 预览上限，请使用原生对比。');
      }
      text = (existing ?? await vscode.workspace.openTextDocument(uri)).getText();
    } else if (uri.scheme === GitContentProvider.scheme) {
      const ref = new URLSearchParams(uri.query).get('sha');
      if (!ref || ref === EMPTY_TREE_REF) return '';
      const file = decodeSnapshotPath(uri);
      const key = `${git.root}\0${ref}:${file}`;
      const cached = this.snapshots.get(key);
      if (cached !== undefined) {
        this.snapshots.delete(key);
        this.snapshots.set(key, cached);
        return cached;
      }
      try {
        text = await git.run(['show', `${ref}:${file}`], undefined, { maxBytes: MAX_CONTENT_BYTES, rejectBinary: true, signal });
      } catch (error) {
        if (signal.aborted) throw error;
        // 新增文件在父提交里没有内容、删除文件在目标提交里没有内容：该侧按空内容处理，
        // 否则整页会因一侧读取失败而只显示一条 git 报错
        if (await isPathMissingInRevision(git, ref, file, signal)) return '';
        throw error;
      }
      if (!signal.aborted && /^[\da-f]{40,64}$/i.test(ref) && !text.includes('\0') && Buffer.byteLength(text) <= MAX_CONTENT_BYTES) {
        this.snapshotBytes -= Buffer.byteLength(this.snapshots.get(key) ?? '');
        this.snapshots.set(key, text);
        this.snapshotBytes += Buffer.byteLength(text);
        while (this.snapshots.size > 8 || this.snapshotBytes > 4 * MAX_CONTENT_BYTES) {
          const oldest = this.snapshots.keys().next().value!;
          this.snapshotBytes -= Buffer.byteLength(this.snapshots.get(oldest)!);
          this.snapshots.delete(oldest);
        }
      }
    } else {
      throw new Error('无法读取此版本。');
    }
    if (text.includes('\0')) throw new Error('二进制文件无法以文本形式比较，请使用原生对比。');
    if (Buffer.byteLength(text) > MAX_CONTENT_BYTES) throw new Error('文件超过 1.5 MB 预览上限，请使用原生对比。');
    return text;
  }

  private isPinned(page: DiffPage): boolean {
    const group = vscode.window.tabGroups.all.find(item => item.viewColumn === page.panel.viewColumn);
    return Boolean(group?.tabs.some(tab => tab.label === page.panel.title && (tab.isPinned || tab.isDirty)));
  }

  private notice(page: DiffPage, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.output.appendLine(`IDEA Diff: ${message}`);
    page.notice = `${message} 可点击「原生对比」继续查看。`;
    this.post(page, { type: 'notice', id: page.request.token, message: page.notice });
  }

  private post(page: DiffPage, message: IdeaDiffToWebview): void {
    if (!page.ready || page.disposed) return;
    void page.panel.webview.postMessage(message).then(undefined, () => undefined);
  }

  dispose(): void {
    this.disposed = true;
    for (const page of [...this.pages]) page.panel.dispose();
    for (const disposable of this.subscriptions) disposable.dispose();
    this.snapshots.clear();
    this.snapshotBytes = 0;
  }
}

function sameDiff(a: OpenedDiffInfo, b: OpenedDiffInfo): boolean {
  return a.leftUri.toString() === b.leftUri.toString() && a.rightUri.toString() === b.rightUri.toString();
}

function isEmptySnapshot(uri: vscode.Uri): boolean {
  return uri.scheme === GitContentProvider.scheme && new URLSearchParams(uri.query).get('sha') === EMPTY_TREE_REF;
}

async function resolveSourceUri(info: OpenedDiffInfo, repoRoot: string, side: 'original' | 'modified'): Promise<vscode.Uri> {
  const workspaceUri = info.rightUri.scheme === 'file'
    ? info.rightUri
    : info.leftUri.scheme === 'file'
      ? info.leftUri
      : vscode.Uri.file(path.join(repoRoot, ...info.filePath.split('/')));
  if (vscode.workspace.fs?.stat) {
    try {
      await vscode.workspace.fs.stat(workspaceUri);
      return workspaceUri;
    } catch {
      // 文件已在工作区被删除或重命名，继续回退到差异里的可读快照
    }
  } else if (workspaceUri === info.rightUri || workspaceUri === info.leftUri) {
    return workspaceUri;
  }
  const preferred = side === 'original' ? info.leftUri : info.rightUri;
  const alternate = side === 'original' ? info.rightUri : info.leftUri;
  return !isEmptySnapshot(preferred) ? preferred : alternate;
}

function revisionLabel(uri: vscode.Uri): string {
  if (uri.scheme === 'file') return 'Working Tree · 可编辑';
  const ref = new URLSearchParams(uri.query).get('sha') ?? '';
  return ref === EMPTY_TREE_REF ? '空版本' : `${ref.slice(0, 8)} · 只读`;
}

export function languageForFile(file: string): string {
  const extension = path.posix.extname(file).toLowerCase();
  const languages: Record<string, string> = {
    '.ts': 'typescript', '.tsx': 'typescript', '.js': 'javascript', '.jsx': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
    '.py': 'python', '.java': 'java', '.kt': 'kotlin', '.kts': 'kotlin', '.go': 'go', '.rs': 'rust',
    '.json': 'json', '.jsonc': 'json', '.css': 'css', '.scss': 'scss', '.less': 'less', '.html': 'html', '.vue': 'html',
    '.xml': 'xml', '.svg': 'xml', '.md': 'markdown', '.yaml': 'yaml', '.yml': 'yaml', '.sh': 'shell', '.bash': 'shell',
    '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.hpp': 'cpp', '.cs': 'csharp', '.rb': 'ruby', '.php': 'php', '.sql': 'sql', '.toml': 'ini',
  };
  return languages[extension] ?? 'plaintext';
}

function settingsFor(request: IdeaDiffRequest): DiffEditorSettings {
  return editorSettings(vscode.Uri.file(path.join(request.git.root, ...request.info.filePath.split('/'))), languageForFile(request.info.filePath));
}

export function editorSettings(uri?: vscode.Uri, languageId?: string): DiffEditorSettings {
  const config = vscode.workspace.getConfiguration('editor', uri ? { uri, languageId: languageId ?? 'plaintext' } : undefined);
  return {
    fontFamily: config.get<string>('fontFamily', 'monospace'), fontSize: config.get<number>('fontSize', 14),
    fontWeight: config.get<string>('fontWeight', 'normal'), lineHeight: config.get<number>('lineHeight', 0),
    fontLigatures: config.get<boolean | string>('fontLigatures', false), tabSize: config.get<number>('tabSize', 4),
    insertSpaces: config.get<boolean>('insertSpaces', true), renderWhitespace: config.get<DiffEditorSettings['renderWhitespace']>('renderWhitespace', 'selection'),
  };
}
