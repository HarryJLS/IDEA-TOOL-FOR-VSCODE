import * as path from 'path';
import * as vscode from 'vscode';
import { computeDiffHunks, findTargetHunkIndex, type DiffHunk } from '../git/diffHunks';
import { EMPTY_TREE_REF, GitContentProvider } from './gitContentProvider';

export type DiffSourceId = 'commit' | 'log';

export interface DiffOpenOptions {
  edge?: 'first' | 'last';
  /** 从原生 Diff 连续导航时保留原生模式。 */
  native?: boolean;
}

export interface OpenedDiffInfo {
  leftUri: vscode.Uri;
  rightUri: vscode.Uri;
  filePath: string;
  index: number;
  total: number;
  custom?: boolean;
}

export interface DiffNavigationSource {
  readonly id: DiffSourceId;
  getRepositoryRoot?(): string | undefined;
  /** 获取当前已打开的 Diff 信息（若当前无文件上下文则返回 undefined） */
  getCurrentDiff(): OpenedDiffInfo | undefined;
  /** 判断某个 Diff 标签页是否属于该数据源，并同步其当前文件索引 */
  syncFromTab(original: vscode.Uri, modified: vscode.Uri): OpenedDiffInfo | undefined;
  /** 按 delta (-1 | 1) 打开上一个/下一个变更文件的 Diff */
  openAdjacentDiff(delta: -1 | 1, options?: DiffOpenOptions): Promise<OpenedDiffInfo | undefined>;
}

export interface CustomDiffHost {
  isActive(sourceId?: DiffSourceId): boolean;
  navigate(delta: -1 | 1): void;
  reveal(info: OpenedDiffInfo, edge: 'first' | 'last'): boolean;
  jumpToSource?(): Promise<void> | void;
}

/**
 * 跨文件 Diff 变更导航器（统一服务 Git Commit 与 Git Log 打开的 Diff）。
 *
 * 复刻 IntelliJ IDEA 的「上一个修改 / 下一个修改」交互：
 * 1. 监控当前活动标签页，只要是 git-jetlog 参与的 Diff（无论焦点在左栏还是右栏），
 *    立即将上下文 `gitJetLog.inDiff` 置为 true，确保标题栏始终成对展示 `↑` 与 `↓` 按钮；
 * 2. 点击「上一个修改 / 下一个修改」时，优先在当前文件的变更块间跳转；
 * 3. 若已到达当前文件的第一个或最后一个修改，自动切换到本次提交/待提交列表中的上一个或下一个文件，
 *    并定位到目标文件的最后一个或第一个修改。
 */
export class DiffNavigator implements vscode.Disposable {
  private readonly sources = new Map<DiffSourceId, DiffNavigationSource>();
  private readonly disposables: vscode.Disposable[] = [];
  /** 按文档版本缓存已算好的 Hunks，连续在同文件内按 F7 / 下一个更改时不重复跑 Myers Diff */
  private readonly hunkCache = new Map<string, DiffHunk[]>();
  private static readonly HUNK_CACHE_LIMIT = 8;
  private activeSourceId: DiffSourceId | undefined;
  private inDiffContext = false;
  private customHost: CustomDiffHost | undefined;

  bindCustomHost(host: CustomDiffHost): void {
    this.customHost = host;
  }

  async openAdjacentCustomDiff(sourceId: DiffSourceId, info: OpenedDiffInfo, delta: -1 | 1, repositoryRoot?: string): Promise<boolean> {
    const source = this.sources.get(sourceId);
    if (repositoryRoot && source?.getRepositoryRoot && source.getRepositoryRoot() !== repositoryRoot) return false;
    if (!source?.syncFromTab(info.leftUri, info.rightUri)) return false;
    const next = await source.openAdjacentDiff(delta, { edge: delta > 0 ? 'first' : 'last' });
    if (!next) return false;
    if (!next.custom) await this.revealBoundaryHunk(next, delta > 0 ? 'first' : 'last');
    return true;
  }

  constructor() {
    if (typeof vscode.window.onDidChangeActiveTextEditor === 'function') {
      this.disposables.push(vscode.window.onDidChangeActiveTextEditor(() => this.refreshDiffContext()));
    }
    if (typeof vscode.window.tabGroups?.onDidChangeTabs === 'function') {
      this.disposables.push(vscode.window.tabGroups.onDidChangeTabs(() => this.refreshDiffContext()));
    }
    if (typeof vscode.window.tabGroups?.onDidChangeTabGroups === 'function') {
      this.disposables.push(vscode.window.tabGroups.onDidChangeTabGroups(() => this.refreshDiffContext()));
    }
    this.refreshDiffContext();
  }

  registerSource(source: DiffNavigationSource): void {
    this.sources.set(source.id, source);
  }

  /** 打开 Diff 后记录所属来源，并立即更新标题栏上下文 */
  notifyDiffOpened(sourceId: DiffSourceId): void {
    this.activeSourceId = sourceId;
    this.setInDiffContext(true);
  }

  /** F4 跳转到当前 Diff 对应的工作区实际源文件（兼容 IDEA Diff 页面与原生 Diff 编辑器）。 */
  async jumpToSource(): Promise<void> {
    if (this.customHost?.isActive()) {
      await this.customHost.jumpToSource?.();
      return;
    }
    const { source, current, tabInput } = this.resolveActiveSource();
    if (!tabInput) return;
    const activeEditor = vscode.window.activeTextEditor;
    const rawLine = activeEditor?.selection.active.line ?? 0;

    let targetUri: vscode.Uri = tabInput.modified;
    if (tabInput.modified.scheme === 'file') {
      targetUri = tabInput.modified;
    } else if (tabInput.original.scheme === 'file') {
      targetUri = tabInput.original;
    } else {
      const root = source?.getRepositoryRoot?.();
      if (root && current?.filePath) {
        const candidate = vscode.Uri.file(path.join(root, ...current.filePath.split('/')));
        try {
          if (vscode.workspace.fs?.stat) {
            await vscode.workspace.fs.stat(candidate);
            targetUri = candidate;
          }
        } catch {
          // 工作区文件不存在时回退到快照
        }
      }
    }

    const doc = await vscode.workspace.openTextDocument(targetUri);
    const line = Math.max(0, Math.min(doc.lineCount - 1, rawLine));
    await vscode.window.showTextDocument(doc, {
      selection: new vscode.Range(line, 0, line, 0),
      viewColumn: activeEditor?.viewColumn,
    });
  }

  /** 打开指定文件 Diff 后，自动定位到首处或末处更改 */
  async revealOpenedDiff(info: OpenedDiffInfo, edge: 'first' | 'last' = 'first'): Promise<void> {
    if (this.customHost?.reveal(info, edge)) return;
    await this.revealBoundaryHunk(info, edge);
  }

  /** 执行「上一个修改 (-1)」或「下一个修改 (+1)」 */
  async navigate(delta: -1 | 1, preferredSource?: DiffSourceId): Promise<void> {
    if (this.customHost?.isActive(preferredSource)) {
      this.customHost.navigate(delta);
      return;
    }
    const { source, current, tabInput, unmatchedOurs } = this.resolveActiveSource(preferredSource);
    if (unmatchedOurs || !source) {
      await fallbackCompareChange(delta);
      return;
    }

    // 当前活动标签页正是该来源的 Diff：先尝试在当前文件内跳到上一处/下一处修改
    if (current && tabInput && urisMatchDiff(tabInput.original, tabInput.modified, current)) {
      const movedInside = await this.jumpWithinOpenDiff(current, delta);
      if (movedInside) return;
    }

    // 已在文件首/尾修改（或尚未打开 Diff）：切换到相邻文件并定位到首/尾修改
    const seqBefore = getDiffOpenSeq();
    const next = await source.openAdjacentDiff(delta, { edge: delta > 0 ? 'first' : 'last', native: Boolean(tabInput) });
    if (!next) {
      if (getDiffOpenSeq() !== seqBefore) return;
      await fallbackCompareChange(delta);
      return;
    }

    this.activeSourceId = source.id;
    this.setInDiffContext(true);
    if (!next.custom) await this.revealBoundaryHunk(next, delta > 0 ? 'first' : 'last');
  }

  /** 在当前已打开的 Diff 中跳转到上一个/下一个变更块；到达边界返回 false */
  private async jumpWithinOpenDiff(info: OpenedDiffInfo, delta: -1 | 1): Promise<boolean> {
    const sequence = getDiffOpenSeq();
    const hunks = await this.loadHunks(info.leftUri, info.rightUri);
    if (sequence !== getDiffOpenSeq()) return true;
    if (hunks.length === 0) return false;

    const { editor, side } = this.findDiffEditor(info.leftUri, info.rightUri);
    if (!editor) return false;

    const currentLine = editor.selection.active.line;
    const targetIdx = findTargetHunkIndex(hunks, currentLine, delta, side);
    if (targetIdx < 0) return false;

    this.focusHunk(editor, hunks[targetIdx], side);
    this.showStatusHint(info, targetIdx + 1, hunks.length);
    return true;
  }

  /** 刚切到新文件后，自动滚动并定位到该文件的第一处（向下）或最后一处（向上）修改 */
  private async revealBoundaryHunk(
    info: OpenedDiffInfo,
    edge: 'first' | 'last',
  ): Promise<void> {
    const sequence = getDiffOpenSeq();
    const hunks = await this.loadHunks(info.leftUri, info.rightUri);
    if (sequence !== getDiffOpenSeq()) return;
    const editorInfo = await this.waitForDiffEditor(info.leftUri, info.rightUri);
    if (sequence !== getDiffOpenSeq()) return;
    if (!editorInfo || hunks.length === 0) {
      this.showStatusHint(info, 0, hunks.length);
      return;
    }

    const idx = edge === 'first' ? 0 : hunks.length - 1;
    this.focusHunk(editorInfo.editor, hunks[idx], editorInfo.side);
    this.showStatusHint(info, idx + 1, hunks.length);
  }

  private async loadHunks(leftUri: vscode.Uri, rightUri: vscode.Uri): Promise<DiffHunk[]> {
    try {
      const [leftDoc, rightDoc] = await Promise.all([
        vscode.workspace.openTextDocument(leftUri),
        vscode.workspace.openTextDocument(rightUri),
      ]);
      // 注意：测试 mock 的 TextDocument 可能没有 version 字段，此时直接按实际文本计算避免命中陈旧缓存
      const hasVersions =
        typeof leftDoc.version === 'number' && typeof rightDoc.version === 'number';
      const cacheKey = hasVersions
        ? `${leftUri.toString()}@${leftDoc.version}|${rightUri.toString()}@${rightDoc.version}`
        : undefined;
      if (cacheKey) {
        const cached = this.hunkCache.get(cacheKey);
        if (cached) {
          this.hunkCache.delete(cacheKey);
          this.hunkCache.set(cacheKey, cached);
          return cached;
        }
      }
      const hunks = computeDiffHunks(leftDoc.getText(), rightDoc.getText());
      if (cacheKey) {
        this.hunkCache.set(cacheKey, hunks);
        if (this.hunkCache.size > DiffNavigator.HUNK_CACHE_LIMIT) {
          const oldest = this.hunkCache.keys().next().value;
          if (oldest !== undefined) this.hunkCache.delete(oldest);
        }
      }
      return hunks;
    } catch {
      return [];
    }
  }

  private findDiffEditor(
    leftUri: vscode.Uri,
    rightUri: vscode.Uri,
  ): { editor: vscode.TextEditor; side: 'original' | 'modified' } | { editor: undefined; side: 'modified' } {
    const leftKey = leftUri.toString();
    const rightKey = rightUri.toString();

    const leftIsEmpty = isEmptyTreeUri(leftUri);
    const rightIsEmpty = isEmptyTreeUri(rightUri);
    const visible = vscode.window.visibleTextEditors;
    const rightEditor = visible.find((e) => e.document.uri.toString() === rightKey);
    const leftEditor = visible.find((e) => e.document.uri.toString() === leftKey);

    // 优先使用当前有焦点的那一侧（若焦点恰好落在 EMPTY 空树侧且另一侧可见，则定位非空内容侧）
    const active = vscode.window.activeTextEditor;
    if (active) {
      const key = active.document.uri.toString();
      if (key === rightKey && (!rightIsEmpty || !leftEditor)) {
        return { editor: active, side: 'modified' };
      }
      if (key === leftKey && (!leftIsEmpty || !rightEditor)) {
        return { editor: active, side: 'original' };
      }
    }

    // 若右侧是删除后的空树，优先定位左侧；否则优先右侧（工作区/新版本）
    if (rightIsEmpty && leftEditor) return { editor: leftEditor, side: 'original' };
    if (rightEditor) return { editor: rightEditor, side: 'modified' };
    if (leftEditor) return { editor: leftEditor, side: 'original' };
    return { editor: undefined, side: 'modified' };
  }

  private async waitForDiffEditor(
    leftUri: vscode.Uri,
    rightUri: vscode.Uri,
  ): Promise<{ editor: vscode.TextEditor; side: 'original' | 'modified' } | undefined> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const found = this.findDiffEditor(leftUri, rightUri);
      if (found.editor) return found;
      await new Promise((r) => setTimeout(r, 25));
    }
    return undefined;
  }

  private focusHunk(
    editor: vscode.TextEditor,
    hunk: DiffHunk,
    side: 'original' | 'modified',
  ): void {
    const start = side === 'original' ? hunk.originalStart : hunk.modifiedStart;
    const end = side === 'original' ? hunk.originalEnd : hunk.modifiedEnd;
    const lineCount = editor.document.lineCount;
    const safeStart = Math.max(0, Math.min(Math.max(0, lineCount - 1), start));
    const safeEnd = Math.max(safeStart, Math.min(Math.max(0, lineCount - 1), end));

    const pos = new vscode.Position(safeStart, 0);
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(
      new vscode.Range(safeStart, 0, safeEnd, 0),
      vscode.TextEditorRevealType.InCenter,
    );
  }

  private showStatusHint(info: OpenedDiffInfo, hunkNum: number, hunkTotal: number): void {
    const name = path.posix.basename(info.filePath);
    const filePart = `${name} (${info.index + 1}/${info.total})`;
    const hunkPart = hunkTotal > 0 ? ` · 修改 ${hunkNum}/${hunkTotal}` : '';
    void vscode.window.setStatusBarMessage(`IDEA Git: ${filePart}${hunkPart}`, 3500);
  }

  private resolveActiveSource(preferredSource?: DiffSourceId): {
    source: DiffNavigationSource | undefined;
    current: OpenedDiffInfo | undefined;
    tabInput: { original: vscode.Uri; modified: vscode.Uri } | undefined;
    unmatchedOurs: boolean;
  } {
    const tabInput = getActiveDiffTabInput();

    if (preferredSource) {
      const src = this.sources.get(preferredSource);
      if (src) {
        const synced = tabInput ? src.syncFromTab(tabInput.original, tabInput.modified) : undefined;
        return { source: src, current: synced ?? src.getCurrentDiff(), tabInput, unmatchedOurs: false };
      }
    }

    // 优先匹配当前活动 Diff 标签页真正归属的来源（Commit 或 Log）
    if (tabInput) {
      const order: DiffSourceId[] = this.activeSourceId
        ? [this.activeSourceId, ...Array.from(this.sources.keys()).filter((id) => id !== this.activeSourceId)]
        : Array.from(this.sources.keys());

      for (const id of order) {
        const src = this.sources.get(id);
        const synced = src?.syncFromTab(tabInput.original, tabInput.modified);
        if (src && synced) {
          this.activeSourceId = id;
          return { source: src, current: synced, tabInput, unmatchedOurs: false };
        }
      }

      // 当前激活的是旧提交或不相关来源的 git-jetlog diff，不误切到其他提交
      if (isOurDiffTab(tabInput)) {
        return { source: undefined, current: undefined, tabInput, unmatchedOurs: true };
      }
    }

    if (this.activeSourceId) {
      const src = this.sources.get(this.activeSourceId);
      if (src) return { source: src, current: src.getCurrentDiff(), tabInput, unmatchedOurs: false };
    }

    for (const src of this.sources.values()) {
      if (src.getCurrentDiff()) return { source: src, current: src.getCurrentDiff(), tabInput, unmatchedOurs: false };
    }

    const fallback = this.sources.get('commit') ?? this.sources.get('log');
    return { source: fallback, current: fallback?.getCurrentDiff(), tabInput, unmatchedOurs: false };
  }

  private refreshDiffContext(): void {
    const tabInput = getActiveDiffTabInput();
    const isOurs = Boolean(tabInput && isOurDiffTab(tabInput));
    this.setInDiffContext(isOurs);
    if (!isOurs || !tabInput) return;

    // 切到同提交或同待提交列表的另一个已打开 Diff 标签页时，同步更新列表中的文件高亮
    const order: DiffSourceId[] = this.activeSourceId
      ? [this.activeSourceId, ...Array.from(this.sources.keys()).filter((id) => id !== this.activeSourceId)]
      : Array.from(this.sources.keys());
    for (const id of order) {
      const src = this.sources.get(id);
      if (src?.syncFromTab(tabInput.original, tabInput.modified)) {
        this.activeSourceId = id;
        break;
      }
    }
  }

  private setInDiffContext(next: boolean): void {
    if (this.inDiffContext === next) return;
    this.inDiffContext = next;
    void vscode.commands.executeCommand?.('setContext', 'gitJetLog.inDiff', next);
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
    this.hunkCache.clear();
    this.sources.clear();
    this.customHost = undefined;
  }
}

let diffOpenSeq = 0;

/** 标记一次新的 Diff 打开请求，返回单调递增序号以防并发旧请求误关新标签页 */
export function beginDiffOpen(): number {
  return ++diffOpenSeq;
}

export function isLatestDiffOpen(token: number): boolean {
  return token === diffOpenSeq;
}

export function getDiffOpenSeq(): number {
  return diffOpenSeq;
}

/**
 * 打开新的变更对比页面后，自动关闭之前由本插件打开的其他 Diff 标签页。
 *
 * 仅在配置 `gitJetLog.reuseDiffTab` 开启（默认）时生效，且跳过：
 * - 刚打开的目标 Diff 标签页；
 * - 用户手动固定（isPinned）的标签页；
 * - 含有未保存编辑（isDirty）的标签页，避免弹出保存确认框打断浏览；
 * - 非本插件（不含 git-jetlog scheme）的任何普通代码或内置 Git Diff 标签页。
 */
export async function closeOtherDiffTabs(
  keepLeftUri: vscode.Uri,
  keepRightUri: vscode.Uri,
  openToken?: number,
): Promise<void> {
  if (openToken !== undefined && !isLatestDiffOpen(openToken)) return;

  const enabled = vscode.workspace
    ?.getConfiguration?.('gitJetLog')
    ?.get<boolean>('reuseDiffTab', true);
  if (enabled === false) return;

  const tabGroups = vscode.window.tabGroups;
  if (!tabGroups || !Array.isArray(tabGroups.all) || typeof tabGroups.close !== 'function') {
    return;
  }

  const keepLeft = keepLeftUri.toString();
  const keepRight = keepRightUri.toString();
  let targetTabFound = false;
  const toClose: vscode.Tab[] = [];

  for (const group of tabGroups.all) {
    if (!Array.isArray(group.tabs)) continue;
    for (const tab of group.tabs) {
      const input = tab.input as { original?: vscode.Uri; modified?: vscode.Uri } | undefined;
      if (!input?.original || !input?.modified) continue;
      if (!isOurDiffTab({ original: input.original, modified: input.modified })) continue;

      if (input.original.toString() === keepLeft && input.modified.toString() === keepRight) {
        targetTabFound = true;
        continue;
      }

      if (tab.isPinned || tab.isDirty) continue;
      toClose.push(tab);
    }
  }

  if (!targetTabFound || toClose.length === 0) return;

  try {
    await tabGroups.close(toClose, true);
  } catch {
    // 标签页可能在关闭前已被用户手动关闭，忽略即可
  }
}

function isOurDiffTab(tabInput: { original: vscode.Uri; modified: vscode.Uri }): boolean {
  return (
    tabInput.original.scheme === GitContentProvider.scheme ||
    tabInput.modified.scheme === GitContentProvider.scheme
  );
}

async function fallbackCompareChange(delta: -1 | 1): Promise<void> {
  const command =
    delta > 0
      ? 'workbench.action.compareEditor.nextChange'
      : 'workbench.action.compareEditor.previousChange';
  await vscode.commands.executeCommand?.(command);
}

function getActiveDiffTabInput(): { original: vscode.Uri; modified: vscode.Uri } | undefined {
  const activeInput = vscode.window.tabGroups?.activeTabGroup?.activeTab?.input as
    | { original?: vscode.Uri; modified?: vscode.Uri }
    | undefined;
  if (activeInput?.original && activeInput?.modified) {
    return { original: activeInput.original, modified: activeInput.modified };
  }

  // 上下分屏时焦点可能在下方 Git Log 面板，顺带检查其他可见编辑器组的活动标签页是否为本插件 Diff
  const groups = vscode.window.tabGroups?.all ?? [];
  for (const group of groups) {
    const input = group.activeTab?.input as
      | { original?: vscode.Uri; modified?: vscode.Uri }
      | undefined;
    if (
      input?.original &&
      input?.modified &&
      (input.original.scheme === GitContentProvider.scheme ||
        input.modified.scheme === GitContentProvider.scheme)
    ) {
      return { original: input.original, modified: input.modified };
    }
  }
  return undefined;
}

function urisMatchDiff(
  original: vscode.Uri,
  modified: vscode.Uri,
  info: OpenedDiffInfo,
): boolean {
  return (
    original.toString() === info.leftUri.toString() &&
    modified.toString() === info.rightUri.toString()
  );
}

function isEmptyTreeUri(uri: vscode.Uri): boolean {
  return (
    uri.scheme === GitContentProvider.scheme &&
    new URLSearchParams(uri.query).get('sha') === EMPTY_TREE_REF
  );
}
