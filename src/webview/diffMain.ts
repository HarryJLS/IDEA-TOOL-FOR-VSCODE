import * as monaco from 'monaco-editor/esm/vs/editor/editor.api';
import 'monaco-editor/esm/vs/editor/contrib/clipboard/browser/clipboard.js';
import 'monaco-editor/esm/vs/editor/contrib/find/browser/findController.js';
import 'monaco-editor/esm/vs/editor/contrib/wordOperations/browser/wordOperations.js';
import 'monaco-editor/esm/vs/editor/contrib/hover/browser/hoverContribution.js';
import 'monaco-editor/esm/vs/editor/contrib/bracketMatching/browser/bracketMatching.js';
import 'monaco-editor/esm/vs/editor/browser/coreCommands.js';
import 'monaco-editor/esm/vs/basic-languages/monaco.contribution.js';
import 'monaco-editor/esm/vs/base/browser/ui/codicons/codicon/codicon.css';
import type {
  CommitCheckState,
  DiffChange,
  DiffInlineChange,
  DiffWorkerRequest,
  DiffWorkerResult,
  IdeaDiffData,
  IdeaDiffFromWebview,
  IdeaDiffToWebview,
  SerializedChangeSelection,
} from '../diffTypes';
import {
  adjacentChangeIndex,
  changeAtLine,
  countDiffStats,
  diffChangeKind,
  mapDiffLine,
  visibleDiffChanges,
} from './diffLayout';
import {
  buildCommitText,
  changeCheckState,
  commitStateFromSelections,
  isLineIncluded,
  selectionsFromCommitState,
  serializeCommitSelections,
  summarizeCommitSelection,
  toggleChangeSelection,
  toggleLineSelection,
  type ChangeSelection,
} from './commitSelection';
import { applyChangeFromOriginal } from './applyChange';

declare function acquireVsCodeApi(): {
  postMessage(message: IdeaDiffFromWebview): void;
  getState(): PersistedState | undefined;
  setState(state: PersistedState): void;
};

interface SavedView {
  original: monaco.editor.ICodeEditorViewState | null;
  modified: monaco.editor.ICodeEditorViewState | null;
  selected: number;
}
interface PersistedState {
  sync: boolean;
  ignoreWhitespace: boolean;
  views: Record<string, SavedView>;
}

const vscode = acquireVsCodeApi();
const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id)! as T;
const script = element<HTMLScriptElement>('diff-script');
const workerUrls = new Map<string, Promise<string>>();
const activeWorkers = new Set<Worker>();
let closed = false;

async function localWorker(kind: 'diff' | 'editor'): Promise<Worker> {
  let url = workerUrls.get(kind);
  if (!url) {
    const source = kind === 'diff' ? script.dataset.diffWorker! : script.dataset.editorWorker!;
    url = fetch(source).then(response => {
      if (!response.ok) throw new Error('无法加载差异 Worker');
      return response.text();
    }).then(text => URL.createObjectURL(new Blob([text], { type: 'text/javascript' })));
    workerUrls.set(kind, url);
  }
  const resolved = await url;
  if (closed) throw new Error('页面已关闭');
  const worker = new Worker(resolved, { name: `idea-${kind}` });
  activeWorkers.add(worker);
  return worker;
}

(globalThis as typeof globalThis & { MonacoEnvironment: monaco.Environment }).MonacoEnvironment = {
  getWorker: () => localWorker('editor'),
};

const state: PersistedState = vscode.getState() ?? { sync: true, ignoreWhitespace: false, views: {} };
let data: IdeaDiffData | undefined;
let changes: DiffChange[] = [];
let inlineChanges: DiffInlineChange[] = [];
let selected = -1;
let hovered = -1;
let lastSide: 'original' | 'modified' = 'modified';
let diffWorker: Worker | undefined;
let computation = 0;
let requestId = 0;
let pendingEdge: 'first' | 'last' | undefined;
let loading = true;
let awaitingAdjacent = false;
let frame = 0;
let syncing = false;
let noticeTimer: ReturnType<typeof setTimeout> | undefined;
let persistTimer: ReturnType<typeof setTimeout> | undefined;
let leftModel: monaco.editor.ITextModel | undefined;
let rightModel: monaco.editor.ITextModel | undefined;
let currentGutterWidth = 38;
/** 与 changes 下标对应的提交勾选状态；仅从 Commit 工具窗口打开的对比页存在。 */
let commitSelections: ChangeSelection[] | undefined;
/** 差异尚未计算完成时收到的勾选状态（打开文件或 Commit 视图同步过来）。 */
let pendingCommitState: { state: CommitCheckState; selections?: SerializedChangeSelection[] } | undefined;
/** 右侧为工作区文件时允许直接编辑并保存（Ctrl+S）。 */
let editable = false;
/** 磁盘 / 文档中已保存的右侧文本基线与最近一次保存请求的文本 */
let savedText = '';
let lastSaveText: string | undefined;
let saving = false;
let editDiffTimer: ReturnType<typeof setTimeout> | undefined;
let editDiffSeq = 0;
let pendingEditRecalc = false;
/** 正在执行「用左侧覆盖右侧」，期间忽略重复点击并等待重算完成 */
let applyingChange = false;
/** 右侧编辑后差异重算尚未完成，期间禁用应用按钮避免使用过期变更块坐标 */
let editDiffPending = false;

const baseOptions: monaco.editor.IStandaloneEditorConstructionOptions = {
  readOnly: true,
  domReadOnly: true,
  automaticLayout: false,
  minimap: { enabled: false },
  scrollBeyondLastLine: true,
  smoothScrolling: false,
  wordWrap: 'off',
  folding: false,
  glyphMargin: false,
  lineNumbers: 'off',
  lineNumbersMinChars: 0,
  lineDecorationsWidth: 12,
  renderLineHighlight: 'none',
  renderValidationDecorations: 'off',
  occurrencesHighlight: 'off',
  selectionHighlight: true,
  contextmenu: true,
  fixedOverflowWidgets: true,
  links: false,
  padding: { top: 8, bottom: 8 },
  hideCursorInOverviewRuler: true,
  overviewRulerBorder: false,
  stickyScroll: { enabled: false },
};

const original = monaco.editor.create(element('original'), {
  ...baseOptions,
  overviewRulerLanes: 0,
  scrollbar: { vertical: 'hidden', verticalScrollbarSize: 0, horizontalScrollbarSize: 8, useShadows: false },
});
const modified = monaco.editor.create(element('modified'), {
  ...baseOptions,
  lineDecorationsWidth: 14,
  overviewRulerLanes: 3,
  scrollbar: { vertical: 'auto', verticalScrollbarSize: 10, horizontalScrollbarSize: 8, useShadows: false },
});

const leftDecorations = original.createDecorationsCollection();
const rightDecorations = modified.createDecorationsCollection();
const leftSelectedDecorations = original.createDecorationsCollection();
const rightSelectedDecorations = modified.createDecorationsCollection();

const leftGutterEl = element('left-gutter');
const rightGutterEl = element('right-gutter');
const leftGutterHunks = leftGutterEl.querySelector('.gutter-hunks') as HTMLElement;
const leftGutterLines = leftGutterEl.querySelector('.gutter-lines') as HTMLElement;
const rightGutterHunks = rightGutterEl.querySelector('.gutter-hunks') as HTMLElement;
const rightGutterLines = rightGutterEl.querySelector('.gutter-lines') as HTMLElement;
// 旧版 HTML 没有勾选层；查询允许为空，页面其余交互仍可正常初始化
const leftBlockSelects = leftGutterEl.querySelector('.gutter-selects') as HTMLElement | null;
const rightLineSelects = rightGutterEl.querySelector('.gutter-selects') as HTMLElement | null;
const bridgeEl = element('bridge');
const connectionsSvg = document.getElementById('connections')! as unknown as SVGSVGElement;
// 旧版 HTML 没有覆盖按钮层；查询允许为空，不影响其它交互
const bridgeActionsEl = document.getElementById('bridge-actions') as HTMLElement | null;
const leftRulerEl = element('left-ruler');
const leftRulerCanvas = element<HTMLCanvasElement>('left-ruler-canvas');
const leftRulerThumb = element('left-ruler-thumb');
// 旧版 HTML 可能没有保存按钮；查询允许为空，不影响只读对比
const saveButton = document.getElementById('save') as HTMLButtonElement | null;

const leftHunkPool: HTMLDivElement[] = [];
const rightHunkPool: HTMLDivElement[] = [];
const leftLinePool: HTMLDivElement[] = [];
const rightLinePool: HTMLDivElement[] = [];
const blockSelectPool: HTMLButtonElement[] = [];
const lineSelectPool: HTMLButtonElement[] = [];
const applyButtonPool: HTMLButtonElement[] = [];

/** 扩展侧下发的当前 VS Code 主题语法配色；为空时回退到 Monaco 内置主题的 token 颜色。 */
let themeRules: monaco.editor.ITokenThemeRule[] = [];

function rulerColors(): { inserted: string; deleted: string; changed: string } {
  const style = getComputedStyle(document.body);
  const read = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  return {
    inserted: read('--diff-insert-ruler', '#54ad74'),
    deleted: read('--diff-delete-ruler', '#848f9e'),
    changed: read('--diff-change-ruler', '#5e9be2'),
  };
}

/** 从 CSS 颜色值推导同色系的半透明色，供滚动条等中性控件自适应深浅主题。 */
function withAlpha(cssColor: string, alpha: number, fallback: string): string {
  const value = cssColor.trim();
  const hex = /^#([0-9a-f]{3,8})$/i.exec(value);
  if (hex) {
    let digits = hex[1];
    if (digits.length === 3 || digits.length === 4) {
      digits = digits.split('').map(ch => ch + ch).join('');
    }
    if (digits.length >= 6) {
      const r = parseInt(digits.slice(0, 2), 16);
      const g = parseInt(digits.slice(2, 4), 16);
      const b = parseInt(digits.slice(4, 6), 16);
      return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }
  }
  const rgb = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(value);
  if (rgb) return `rgba(${Number(rgb[1])}, ${Number(rgb[2])}, ${Number(rgb[3])}, ${alpha})`;
  return fallback;
}

function applyTheme(): void {
  const style = getComputedStyle(document.body);
  const color = (name: string, fallback: string) => style.getPropertyValue(`--vscode-${name}`).trim() || fallback;
  const light = document.body.classList.contains('vscode-light') || document.body.classList.contains('vscode-high-contrast-light');
  const highContrast = document.body.classList.contains('vscode-high-contrast');
  const foreground = color('editor-foreground', light ? '#333333' : '#d4d4d4');
  // 滚动条滑块不使用主题里的 scrollbarSlider 颜色（部分主题会偏红/高饱和），改为按编辑器前景色推导的中性灰，
  // 并随浅色 / 深色 / 高对比度主题与切换主题实时更新。
  const thumb = withAlpha(foreground, highContrast ? 0.5 : 0.24, light ? 'rgba(60, 60, 60, 0.24)' : 'rgba(200, 200, 200, 0.24)');
  const thumbHover = withAlpha(foreground, highContrast ? 0.72 : 0.4, light ? 'rgba(60, 60, 60, 0.4)' : 'rgba(200, 200, 200, 0.4)');
  const thumbActive = withAlpha(foreground, highContrast ? 0.88 : 0.55, light ? 'rgba(60, 60, 60, 0.55)' : 'rgba(200, 200, 200, 0.55)');
  const rootStyle = document.documentElement.style;
  rootStyle.setProperty('--diff-thumb-bg', thumb);
  rootStyle.setProperty('--diff-thumb-hover', thumbHover);
  rootStyle.setProperty('--diff-thumb-active', thumbActive);
  monaco.editor.defineTheme('idea-vscode', {
    base: highContrast ? 'hc-black' : document.body.classList.contains('vscode-high-contrast-light') ? 'hc-light' : light ? 'vs' : 'vs-dark',
    inherit: true,
    rules: themeRules,
    colors: {
      'editor.background': color('editor-background', light ? '#ffffff' : '#1e1e1e'),
      'editor.foreground': color('editor-foreground', light ? '#333333' : '#d4d4d4'),
      'editorLineNumber.foreground': color('editorLineNumber-foreground', '#858585'),
      'editorLineNumber.activeForeground': color('editorLineNumber-activeForeground', light ? '#333333' : '#c6c6c6'),
      'editor.selectionBackground': color('editor-selectionBackground', light ? '#add6ff' : '#264f78'),
      'editor.inactiveSelectionBackground': color('editor-inactiveSelectionBackground', light ? '#e5ebf1' : '#3a3d41'),
      'editorCursor.foreground': color('editorCursor-foreground', light ? '#000000' : '#ffffff'),
      'editor.lineHighlightBackground': '#00000000',
      'editor.lineHighlightBorder': '#00000000',
      'editorWidget.background': color('editorWidget-background', light ? '#f3f3f3' : '#252526'),
      'editorWidget.border': color('editorWidget-border', '#454545'),
      'editor.findMatchBackground': color('editor-findMatchBackground', '#515c6a'),
      'editorIndentGuide.background1': color('editorIndentGuide-background1', color('editorIndentGuide-background', light ? '#d3d3d366' : '#ffffff14')),
      'editorIndentGuide.activeBackground1': color('editorIndentGuide-activeBackground1', color('editorIndentGuide-activeBackground', light ? '#93939388' : '#ffffff28')),
      'editorBracketMatch.background': color('editorBracketMatch-background', '#00000000'),
      'editorBracketMatch.border': color('editorBracketMatch-border', light ? '#b9b9b980' : '#88888855'),
      'editorWhitespace.foreground': color('editorWhitespace-foreground', light ? '#3333332e' : '#e3e4e224'),
      'scrollbarSlider.background': thumb,
      'scrollbarSlider.hoverBackground': thumbHover,
      'scrollbarSlider.activeBackground': thumbActive,
      'editorOverviewRuler.border': '#00000000',
    },
  });
  monaco.editor.setTheme('idea-vscode');
  if (changes.length) {
    decorate();
    drawLeftRuler();
  }
  scheduleDraw();
}
applyTheme();
const themeObserver = new MutationObserver(applyTheme);
themeObserver.observe(document.body, { attributes: true, attributeFilter: ['class', 'style', 'data-vscode-theme-id'] });

function persist(): void {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    saveView();
    vscode.setState(state);
  }, 150);
}
function saveView(): void {
  if (!data || loading) return;
  const key = data.key;
  delete state.views[key];
  state.views[key] = { original: original.saveViewState(), modified: modified.saveViewState(), selected };
  const keys = Object.keys(state.views);
  for (const old of keys.slice(0, Math.max(0, keys.length - 16))) delete state.views[old];
}

function lineAt(editor: monaco.editor.IStandaloneCodeEditor, top: number): number {
  return Math.max(0, (top - editor.getTopForLineNumber(1)) / editor.getOption(monaco.editor.EditorOption.lineHeight));
}
function topAt(editor: monaco.editor.IStandaloneCodeEditor, line: number): number {
  return editor.getTopForLineNumber(1) + line * editor.getOption(monaco.editor.EditorOption.lineHeight);
}
function syncScroll(source: monaco.editor.IStandaloneCodeEditor, target: monaco.editor.IStandaloneCodeEditor, fromOriginal: boolean): void {
  if (!state.sync || syncing || loading) return;
  const targetTop = topAt(target, mapDiffLine(changes, lineAt(source, source.getScrollTop()), fromOriginal));
  syncing = true;
  target.setScrollTop(Math.max(0, targetTop), monaco.editor.ScrollType.Immediate);
  syncing = false;
}

original.onDidScrollChange(event => {
  if (event.scrollTopChanged) syncScroll(original, modified, true);
  scheduleDraw();
  persist();
});
modified.onDidScrollChange(event => {
  if (event.scrollTopChanged) syncScroll(modified, original, false);
  scheduleDraw();
  persist();
});
original.onDidFocusEditorText(() => { lastSide = 'original'; scheduleDraw(); });
modified.onDidFocusEditorText(() => { lastSide = 'modified'; scheduleDraw(); });
modified.onDidChangeModelContent(() => {
  if (syncing || !data || !editable) return;
  data.modified = modified.getValue();
  updateSaveState();
  if (loading) {
    pendingEditRecalc = true;
    return;
  }
  if (applyingChange) {
    // 用左侧覆盖右侧：由 applyChangeFromLeft 立即触发重算
    scheduleDraw();
    return;
  }
  scheduleEditDiff();
  scheduleDraw();
});
for (const [editor, side] of [[original, 'original'], [modified, 'modified']] as const) {
  editor.onDidChangeCursorPosition(event => {
    if (loading || syncing) return;
    if (event.source !== 'api' && editor.hasTextFocus()) {
      const line = event.position.lineNumber - 1;
      const index = changeAtLine(changes, line, side === 'original');
      if (index !== selected) {
        selected = index;
        decorateSelected();
        updateCounter();
      }
      persist();
    }
    scheduleDraw();
  });
}

function updateGutterMetrics(): boolean {
  const fontInfo = original.getOption(monaco.editor.EditorOption.fontInfo);
  const lineHeight = original.getOption(monaco.editor.EditorOption.lineHeight);
  const maxLines = Math.max(leftModel?.getLineCount() ?? 1, rightModel?.getLineCount() ?? 1, 1);
  const digits = Math.max(2, String(maxLines).length);
  const charWidth = fontInfo.typicalHalfwidthCharacterWidth || Math.max(7, fontInfo.fontSize * 0.6);
  const nextWidth = Math.max(36, Math.ceil(digits * charWidth + 16));

  for (const gutter of [leftGutterEl, rightGutterEl]) {
    gutter.style.fontFamily = fontInfo.fontFamily;
    gutter.style.fontSize = `${fontInfo.fontSize}px`;
    gutter.style.lineHeight = `${lineHeight}px`;
  }
  if (nextWidth !== currentGutterWidth) {
    currentGutterWidth = nextWidth;
    document.documentElement.style.setProperty('--gutter-width', `${nextWidth}px`);
    return true;
  }
  return false;
}

function syncPoolCount(container: HTMLElement, pool: HTMLDivElement[], count: number, className: string): void {
  while (pool.length < count) {
    const node = document.createElement('div');
    node.className = className;
    container.appendChild(node);
    pool.push(node);
  }
  for (let i = 0; i < pool.length; i++) {
    pool[i].style.display = i < count ? '' : 'none';
  }
}

/** 整块被取消勾选（不是按行部分包含）。 */
function isBlockExcluded(index: number): boolean {
  const selection = commitSelections?.[index];
  return selection !== undefined && selection !== null && selection.size === 0;
}

function blockExcludedClass(index: number): string {
  return isBlockExcluded(index) ? ' excluded' : '';
}

/** 仅从 Commit 工具窗口打开的对比页才移除行号槽的 aria-hidden，让勾选框可被辅助技术访问。 */
function syncCommitAccessibility(): void {
  const canCommit = document.body.classList.contains('can-commit');
  for (const gutter of [leftGutterEl, rightGutterEl]) {
    if (canCommit) gutter.removeAttribute('aria-hidden');
    else gutter.setAttribute('aria-hidden', 'true');
  }
}

function setCommitCheckState(button: HTMLButtonElement, state: CommitCheckState): void {
  button.classList.toggle('checked', state === 'checked');
  button.classList.toggle('partial', state === 'partial');
  button.classList.toggle('unchecked', state === 'unchecked');
  button.setAttribute('aria-checked', state === 'checked' ? 'true' : state === 'partial' ? 'mixed' : 'false');
}

function createCommitCheck(kind: 'block' | 'line'): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `commit-check ${kind}-check`;
  button.setAttribute('role', 'checkbox');
  button.addEventListener('pointerdown', event => event.stopPropagation());
  button.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    if (loading || !data?.canCommit || !commitSelections) return;
    const index = Number(button.dataset.index);
    if (!Number.isInteger(index) || index < 0 || index >= changes.length) return;
    const selection = commitSelections[index] ?? null;
    if (kind === 'block') {
      commitSelections[index] = toggleChangeSelection(selection);
    } else {
      const line = Number(button.dataset.line);
      if (!Number.isInteger(line)) return;
      commitSelections[index] = toggleLineSelection(changes[index], selection, line);
    }
    decorate();
    updateCounter();
    scheduleDraw();
    publishCommitSelection();
  });
  return button;
}

/**
 * 中间行号槽的提交勾选控件：
 * - 左侧（旧版本）行号槽：每个变更块一个勾选框，控制整块包含 / 排除，部分按行选中时显示半选；
 * - 右侧（修改后）行号槽：每个变更行一个勾选框，可直接指定单行 / 多行是否进入提交。
 */
function renderGutterSelects(visible: readonly number[], height: number, leftTop: number, rightTop: number): void {
  const active = Boolean(data?.canCommit && commitSelections && !loading) && Boolean(leftBlockSelects && rightLineSelects);
  if (!active || !leftBlockSelects || !rightLineSelects) {
    for (const button of blockSelectPool) button.style.display = 'none';
    for (const button of lineSelectPool) button.style.display = 'none';
    return;
  }
  const lineHeight = original.getOption(monaco.editor.EditorOption.lineHeight);
  const leftTopOffset = original.getTopForLineNumber(1);
  const rightTopOffset = modified.getTopForLineNumber(1);

  while (blockSelectPool.length < visible.length) {
    const button = createCommitCheck('block');
    leftBlockSelects.appendChild(button);
    blockSelectPool.push(button);
  }
  for (let i = 0; i < blockSelectPool.length; i++) {
    const button = blockSelectPool[i];
    if (i >= visible.length) {
      button.style.display = 'none';
      continue;
    }
    const index = visible[i];
    const change = changes[index];
    const selection = commitSelections![index] ?? null;
    const state = changeCheckState(selection);
    const emptyOriginal = change.originalStart === change.originalEnd;
    // 有原始行时对齐变更块首行中央；纯新增块没有旧行，对齐插入锚点
    const rawTop = leftTopOffset + change.originalStart * lineHeight - leftTop + (emptyOriginal ? 0 : lineHeight / 2);
    const top = Math.round(rawTop);
    button.style.display = top < -lineHeight || top > height + lineHeight ? 'none' : '';
    button.style.top = `${top}px`;
    button.dataset.index = String(index);
    button.dataset.kind = 'block';
    setCommitCheckState(button, state);
    const originalCount = change.originalEnd - change.originalStart;
    const modifiedCount = change.modifiedEnd - change.modifiedStart;
    const kind = diffChangeKind(change);
    const description = kind === 'inserted'
      ? `新增 ${modifiedCount} 行`
      : kind === 'deleted'
        ? `删除 ${originalCount} 行`
        : `修改 ${originalCount} → ${modifiedCount} 行`;
    const title = state === 'checked'
      ? `取消整块提交（${description}）`
      : state === 'partial'
        ? `整块包含到提交（${description}）`
        : `包含整块到提交（${description}）`;
    button.title = title;
    button.setAttribute('aria-label', title);
  }

  const firstVisible = Math.max(0, Math.floor((rightTop - rightTopOffset) / lineHeight) - 1);
  const lastVisible = Math.ceil((rightTop + height - rightTopOffset) / lineHeight) + 1;
  let used = 0;
  for (const index of visible) {
    const change = changes[index];
    if (change.modifiedStart === change.modifiedEnd) continue;
    const start = Math.max(change.modifiedStart, firstVisible);
    const end = Math.min(change.modifiedEnd, lastVisible);
    const selection = commitSelections![index] ?? null;
    for (let line = start; line < end; line++) {
      let button = lineSelectPool[used];
      if (!button) {
        button = createCommitCheck('line');
        rightLineSelects.appendChild(button);
        lineSelectPool.push(button);
      }
      used++;
      const top = Math.round(rightTopOffset + line * lineHeight - rightTop + lineHeight / 2);
      button.style.display = '';
      button.style.top = `${top}px`;
      button.dataset.index = String(index);
      button.dataset.line = String(line);
      const included = isLineIncluded(change, selection, line);
      setCommitCheckState(button, included ? 'checked' : 'unchecked');
      const title = included ? `取消第 ${line + 1} 行提交` : `包含第 ${line + 1} 行到提交`;
      button.title = title;
      button.setAttribute('aria-label', title);
    }
  }
  for (let i = used; i < lineSelectPool.length; i++) lineSelectPool[i].style.display = 'none';
}

/** 中间通道的「用左侧覆盖右侧」按钮：参考 IDEA Diff 变更块上的 >> 箭头。 */
function createApplyButton(): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'apply-left-button';
  button.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3.6 6.4 8 3 12.4M8 3.6 11.4 8 8 12.4" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  button.addEventListener('pointerdown', event => event.stopPropagation());
  button.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    const index = Number(button.dataset.index);
    if (!Number.isInteger(index)) return;
    applyChangeFromLeft(index);
  });
  return button;
}

/** 为当前可见的每个变更块渲染一个覆盖按钮；仅右侧可编辑（工作区文件）时显示。 */
function renderApplyActions(visible: readonly number[], height: number, rightTop: number): void {
  const active = Boolean(editable && data && leftModel && rightModel && changes.length && !loading && bridgeActionsEl);
  if (!active || !bridgeActionsEl) {
    for (const button of applyButtonPool) button.style.display = 'none';
    return;
  }
  const lineHeight = modified.getOption(monaco.editor.EditorOption.lineHeight);
  if (height < lineHeight) {
    for (const button of applyButtonPool) button.style.display = 'none';
    return;
  }
  const rightTopOffset = modified.getTopForLineNumber(1);
  const disabled = applyingChange || editDiffPending;

  while (applyButtonPool.length < visible.length) {
    const button = createApplyButton();
    bridgeActionsEl.appendChild(button);
    applyButtonPool.push(button);
  }
  for (let i = 0; i < applyButtonPool.length; i++) {
    const button = applyButtonPool[i];
    if (i >= visible.length) {
      button.style.display = 'none';
      continue;
    }
    const index = visible[i];
    const change = changes[index];
    const start = change.modifiedStart;
    const end = change.modifiedEnd;
    const top = rightTopOffset + start * lineHeight - rightTop;
    const bottom = rightTopOffset + end * lineHeight - rightTop;
    const center = start === end ? top + lineHeight / 2 : (top + bottom) / 2;
    // 大块跨越整个视口时把按钮钳制在可见范围内，保证始终可点击
    const clamped = Math.max(lineHeight / 2 + 2, Math.min(height - lineHeight / 2 - 2, center));
    const originalCount = change.originalEnd - change.originalStart;
    const modifiedCount = end - start;
    const kind = diffChangeKind(change);
    const description = kind === 'inserted'
      ? `删除右侧新增的 ${modifiedCount} 行`
      : kind === 'deleted'
        ? `恢复左侧被删除的 ${originalCount} 行`
        : `用左侧 ${originalCount} 行替换右侧 ${modifiedCount} 行`;
    const title = `用左侧覆盖右侧（${description}）`;
    button.style.display = '';
    button.style.top = `${Math.round(clamped)}px`;
    button.dataset.index = String(index);
    button.disabled = disabled;
    button.classList.toggle('selected', index === selected);
    button.title = title;
    button.setAttribute('aria-label', title);
  }
}

/** 把单个变更块替换为左侧（历史版本）代码；编辑进入右侧编辑器并走统一的未保存 / 保存流程。 */
function applyChangeFromLeft(index: number): void {
  if (!data || !editable || loading || applyingChange || editDiffPending || !leftModel || !rightModel) return;
  const change = changes[index];
  if (!change) return;
  const previous = rightModel.getValue();
  const next = applyChangeFromOriginal(leftModel.getValue(), previous, change);
  if (next === previous) return;
  applyingChange = true;
  editDiffPending = true;
  clearTimeout(editDiffTimer);
  editDiffTimer = undefined;

  // 仅替换最小差异区间，保留光标、滚动位置与撤销栈（Ctrl+Z 可撤销）
  let prefix = 0;
  const maxPrefix = Math.min(previous.length, next.length);
  while (prefix < maxPrefix && previous.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix++;
  let suffix = 0;
  const maxSuffix = Math.min(previous.length - prefix, next.length - prefix);
  while (suffix < maxSuffix
    && previous.charCodeAt(previous.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)) suffix++;
  const from = rightModel.getPositionAt(prefix);
  const to = rightModel.getPositionAt(previous.length - suffix);
  const text = next.slice(prefix, next.length - suffix);
  modified.executeEdits('apply-left', [{
    range: new monaco.Range(from.lineNumber, from.column, to.lineNumber, to.column),
    text,
    forceMoveMarkers: true,
  }]);
  // executeEdits 同步触发 onDidChangeModelContent；这里立即重算差异，不等防抖
  void recalculateEdited();
  showNotice('已用左侧代码覆盖此更改块，按 Ctrl+S 保存。', 2200);
  scheduleDraw();
}

function renderGutterSide(
  editor: monaco.editor.IStandaloneCodeEditor,
  model: monaco.editor.ITextModel | undefined,
  isOriginal: boolean,
  visible: readonly number[],
  hunksContainer: HTMLElement,
  hunkPool: HTMLDivElement[],
  linesContainer: HTMLElement,
  linePool: HTMLDivElement[],
  height: number,
): void {
  if (!model) {
    syncPoolCount(hunksContainer, hunkPool, 0, 'gutter-hunk');
    syncPoolCount(linesContainer, linePool, 0, 'gutter-line');
    return;
  }
  const scrollTop = editor.getScrollTop();
  const topOffset = editor.getTopForLineNumber(1);
  const lineHeight = editor.getOption(monaco.editor.EditorOption.lineHeight);
  const lineCount = model.getLineCount();

  syncPoolCount(hunksContainer, hunkPool, visible.length, 'gutter-hunk');
  for (let i = 0; i < visible.length; i++) {
    const index = visible[i];
    const change = changes[index];
    const start = isOriginal ? change.originalStart : change.modifiedStart;
    const end = isOriginal ? change.originalEnd : change.modifiedEnd;
    const kind = diffChangeKind(change);
    const stateCls = `${index === selected ? ' selected' : ''}${index === hovered ? ' hovered' : ''}${blockExcludedClass(index)}`;
    const node = hunkPool[i];
    if (start === end) {
      const y = topOffset + start * lineHeight - scrollTop;
      const atEnd = start >= lineCount;
      node.className = `gutter-anchor ${kind}${stateCls}`;
      node.style.top = `${Math.round(atEnd ? y - 1 : y)}px`;
      node.style.height = '1px';
    } else {
      const top = Math.round(topOffset + start * lineHeight - scrollTop);
      const bot = Math.round(topOffset + end * lineHeight - scrollTop);
      node.className = `gutter-hunk ${kind}${stateCls}`;
      node.style.top = `${top}px`;
      node.style.height = `${Math.max(1, bot - top)}px`;
    }
  }

  // 新增/删除整文件的空侧不显示孤立的假行号 "1"
  const emptySide = lineCount === 1 && model.getLineLength(1) === 0 && changes.length > 0;
  const firstLine = Math.max(0, Math.floor((scrollTop - topOffset) / lineHeight));
  const lastLine = Math.min(lineCount - 1, Math.ceil((scrollTop + height - topOffset) / lineHeight));
  const count = !emptySide && lastLine >= firstLine ? lastLine - firstLine + 1 : 0;
  const activeLine = editor.hasTextFocus() ? (editor.getPosition()?.lineNumber ?? -1) : -1;

  syncPoolCount(linesContainer, linePool, count, 'gutter-line');
  for (let i = 0; i < count; i++) {
    const line = firstLine + i;
    const lineNumber = line + 1;
    const node = linePool[i];
    const y = topOffset + line * lineHeight - scrollTop;
    node.textContent = String(lineNumber);
    node.style.height = `${lineHeight}px`;
    node.style.lineHeight = `${lineHeight}px`;
    node.style.transform = `translateY(${Math.round(y)}px)`;
    node.classList.toggle('active', lineNumber === activeLine);
  }
}

function drawLeftRuler(): void {
  const width = leftRulerEl.clientWidth;
  const height = leftRulerEl.clientHeight;
  if (!width || !height) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  leftRulerCanvas.width = Math.round(width * dpr);
  leftRulerCanvas.height = Math.round(height * dpr);
  const ctx = leftRulerCanvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, width, height);
  if (!leftModel || !changes.length) return;

  // 与左侧滑块、右侧 Monaco OverviewRuler 使用同一 scrollHeight 坐标系，短文件下左右刻度严格对齐
  const totalHeight = Math.max(1, original.getScrollHeight(), original.getLayoutInfo().height);
  const palette = rulerColors();
  const markWidth = Math.max(3, Math.min(4, width - 5));
  for (const change of changes) {
    const kind = diffChangeKind(change);
    ctx.fillStyle = palette[kind];
    const startPx = topAt(original, change.originalStart);
    const endPx = topAt(original, change.originalEnd);
    const y = Math.floor((startPx / totalHeight) * height);
    const rawH = Math.ceil(((endPx - startPx) / totalHeight) * height);
    const h = change.originalStart === change.originalEnd ? 2 : Math.max(3, rawH);
    ctx.fillRect(1, Math.min(height - h, Math.max(0, y)), markWidth, h);
  }
}

function updateLeftThumb(): void {
  const height = leftRulerEl.clientHeight;
  if (!height) return;
  const scrollHeight = Math.max(1, original.getScrollHeight());
  const layoutHeight = original.getLayoutInfo().height;
  if (scrollHeight <= layoutHeight + 1) {
    leftRulerThumb.style.height = '0px';
    return;
  }
  const scrollTop = original.getScrollTop();
  const thumbH = Math.max(22, Math.round((layoutHeight / scrollHeight) * height));
  const maxTravel = Math.max(1, height - thumbH);
  const maxScroll = Math.max(1, scrollHeight - layoutHeight);
  const thumbY = Math.round((scrollTop / maxScroll) * maxTravel);
  leftRulerThumb.style.height = `${thumbH}px`;
  leftRulerThumb.style.transform = `translateY(${thumbY}px)`;
}

function scheduleDraw(): void {
  if (!frame) frame = requestAnimationFrame(drawFrame);
}

function drawFrame(): void {
  frame = 0;
  const width = bridgeEl.clientWidth;
  const height = bridgeEl.clientHeight;
  connectionsSvg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  const leftTop = original.getScrollTop();
  const rightTop = modified.getScrollTop();
  const visible = visibleDiffChanges(
    changes,
    lineAt(original, leftTop) - 1,
    lineAt(original, leftTop + height) + 1,
    lineAt(modified, rightTop) - 1,
    lineAt(modified, rightTop + height) + 1,
  );

  renderGutterSide(original, leftModel, true, visible, leftGutterHunks, leftHunkPool, leftGutterLines, leftLinePool, height);
  renderGutterSide(modified, rightModel, false, visible, rightGutterHunks, rightHunkPool, rightGutterLines, rightLinePool, height);
  renderGutterSelects(visible, height, leftTop, rightTop);
  renderApplyActions(visible, height, rightTop);
  updateLeftThumb();

  const leftLineCount = leftModel?.getLineCount() ?? 1;
  const rightLineCount = rightModel?.getLineCount() ?? 1;
  const bound = (value: number) => Math.max(-20000, Math.min(20000, value));
  const cx = width * 0.5;
  const fragment = document.createDocumentFragment();

  for (const index of visible) {
    const change = changes[index];
    const a = bound(Math.round(topAt(original, change.originalStart) - leftTop));
    const b = bound(Math.round(topAt(original, change.originalEnd) - leftTop));
    const c = bound(Math.round(topAt(modified, change.modifiedStart) - rightTop));
    const d = bound(Math.round(topAt(modified, change.modifiedEnd) - rightTop));
    const leftEmpty = change.originalStart === change.originalEnd;
    const rightEmpty = change.modifiedStart === change.modifiedEnd;
    const leftAtEnd = leftEmpty && change.originalStart >= leftLineCount;
    const rightAtEnd = rightEmpty && change.modifiedStart >= rightLineCount;

    const aTop = leftEmpty ? (leftAtEnd ? a - 0.5 : a + 0.5) : a + 0.5;
    const bBot = leftEmpty ? aTop : b - 0.5;
    const cTop = rightEmpty ? (rightAtEnd ? c - 0.5 : c + 0.5) : c + 0.5;
    const dBot = rightEmpty ? cTop : d - 0.5;

    const kind = diffChangeKind(change);
    const group = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    group.setAttribute('class', `diff-link ${kind}${index === selected ? ' selected' : ''}${index === hovered ? ' hovered' : ''}${blockExcludedClass(index)}`);
    group.dataset.index = String(index);

    const title = document.createElementNS('http://www.w3.org/2000/svg', 'title');
    if (kind === 'inserted') {
      title.textContent = `新增 ${change.modifiedEnd - change.modifiedStart} 行（点击定位）`;
    } else if (kind === 'deleted') {
      title.textContent = `删除 ${change.originalEnd - change.originalStart} 行（点击定位）`;
    } else {
      title.textContent = `修改 ${change.originalEnd - change.originalStart} → ${change.modifiedEnd - change.modifiedStart} 行（点击定位）`;
    }
    group.appendChild(title);

    if (b > a || d > c) {
      const ribbon = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      ribbon.setAttribute('class', 'diff-ribbon');
      ribbon.setAttribute('d', `M0 ${a} C${cx} ${a} ${cx} ${c} ${width} ${c} L${width} ${d} C${cx} ${d} ${cx} ${b} 0 ${b} Z`);
      group.appendChild(ribbon);
    }

    const topCurve = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    topCurve.setAttribute('class', 'diff-curve');
    topCurve.setAttribute('d', `M0 ${aTop} C${cx} ${aTop} ${cx} ${cTop} ${width} ${cTop}`);
    group.appendChild(topCurve);

    if (!leftEmpty || !rightEmpty) {
      const bottomCurve = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      bottomCurve.setAttribute('class', 'diff-curve');
      bottomCurve.setAttribute('d', `M0 ${bBot} C${cx} ${bBot} ${cx} ${dBot} ${width} ${dBot}`);
      group.appendChild(bottomCurve);
    }

    fragment.appendChild(group);
  }
  connectionsSvg.replaceChildren(fragment);
}

function buildHunkDecorations(
  change: DiffChange,
  model: monaco.editor.ITextModel,
  isOriginal: boolean,
  isSelected: boolean,
  palette?: { inserted: string; deleted: string; changed: string },
  excluded = false,
): monaco.editor.IModelDeltaDecoration[] {
  const start = isOriginal ? change.originalStart : change.modifiedStart;
  const end = isOriginal ? change.originalEnd : change.modifiedEnd;
  const lineCount = model.getLineCount();
  const kind = diffChangeKind(change);
  const sel = isSelected ? ' selected' : '';
  const ex = excluded ? ' excluded' : '';
  const overviewRuler = !isOriginal && palette
    ? { color: palette[kind], position: monaco.editor.OverviewRulerLane.Right }
    : undefined;
  const stickiness = monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges;

  if (start === end) {
    const line = Math.max(1, Math.min(lineCount, start + 1));
    const atEnd = start >= lineCount;
    const cls = `diff-anchor ${kind}${atEnd ? ' at-end' : ''}${sel}${ex}`;
    return [{
      range: new monaco.Range(line, 1, line, 1),
      options: {
        isWholeLine: true,
        className: cls,
        marginClassName: cls,
        overviewRuler,
        stickiness,
      },
    }];
  }

  const startLine = Math.max(1, Math.min(lineCount, start + 1));
  const endLine = Math.max(startLine, Math.min(lineCount, end));
  const blockCls = `diff-block ${kind}${sel}${ex}`;
  const result: monaco.editor.IModelDeltaDecoration[] = [{
    range: new monaco.Range(startLine, 1, endLine, 1),
    options: {
      isWholeLine: true,
      className: blockCls,
      marginClassName: blockCls,
      overviewRuler,
      stickiness,
    },
  }];

  if (startLine === endLine) {
    const edgeCls = `diff-edge-both ${kind}${sel}${ex}`;
    result.push({
      range: new monaco.Range(startLine, 1, startLine, 1),
      options: { isWholeLine: true, className: edgeCls, marginClassName: edgeCls, stickiness },
    });
  } else {
    const topCls = `diff-edge-top ${kind}${sel}${ex}`;
    const botCls = `diff-edge-bottom ${kind}${sel}${ex}`;
    result.push(
      {
        range: new monaco.Range(startLine, 1, startLine, 1),
        options: { isWholeLine: true, className: topCls, marginClassName: topCls, stickiness },
      },
      {
        range: new monaco.Range(endLine, 1, endLine, 1),
        options: { isWholeLine: true, className: botCls, marginClassName: botCls, stickiness },
      },
    );
  }
  return result;
}

function decorate(): void {
  if (!leftModel || !rightModel) return;
  const palette = rulerColors();
  const stickiness = monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges;

  const forSide = (isOriginal: boolean): monaco.editor.IModelDeltaDecoration[] => {
    const model = isOriginal ? leftModel! : rightModel!;
    const lineCount = model.getLineCount();
    const list: monaco.editor.IModelDeltaDecoration[] = [];
    for (let index = 0; index < changes.length; index++) {
      list.push(...buildHunkDecorations(changes[index], model, isOriginal, false, palette, isBlockExcluded(index)));
    }
    for (const item of inlineChanges) {
      // 整块被排除提交时，不再保留词级高亮，视觉上与「不提交」一致
      if (isBlockExcluded(item.changeIndex)) continue;
      const spans = isOriginal ? item.original : item.modified;
      for (const span of spans) {
        const lineNumber = span.line + 1;
        if (lineNumber < 1 || lineNumber > lineCount) continue;
        const maxCol = model.getLineMaxColumn(lineNumber);
        const startCol = Math.max(1, Math.min(maxCol, span.startColumn + 1));
        const endCol = Math.max(startCol, Math.min(maxCol, span.endColumn + 1));
        if (endCol > startCol) {
          list.push({
            range: new monaco.Range(lineNumber, startCol, lineNumber, endCol),
            options: { inlineClassName: 'diff-inline changed', stickiness },
          });
        }
      }
    }
    return list;
  };

  leftDecorations.set(forSide(true));
  rightDecorations.set(forSide(false));
  decorateSelected();
}

function decorateSelected(): void {
  if (!leftModel || !rightModel || selected < 0 || selected >= changes.length) {
    leftSelectedDecorations.clear();
    rightSelectedDecorations.clear();
    return;
  }
  const change = changes[selected];
  leftSelectedDecorations.set(buildHunkDecorations(change, leftModel, true, true));
  rightSelectedDecorations.set(buildHunkDecorations(change, rightModel, false, true));
}

function setFileName(filePath: string): void {
  const slash = filePath.lastIndexOf('/');
  const dir = slash >= 0 ? filePath.slice(0, slash + 1) : '';
  const base = slash >= 0 ? filePath.slice(slash + 1) : filePath;
  element('file-dir').textContent = dir;
  element('file-base').textContent = base;
  element('file-name').title = filePath;
}

function setRevisionHeading(container: HTMLElement, rawLabel: string, filePath: string): void {
  const cleanLabel = rawLabel.replace(/\s*·\s*(?:只读|可编辑)$/, '');
  const icon = document.createElement('span');
  const iconKind = cleanLabel.startsWith('Working Tree')
    ? 'codicon-file-code'
    : cleanLabel === '空版本'
      ? 'codicon-file'
      : 'codicon-git-commit';
  icon.className = `codicon ${iconKind} rev-icon`;
  const badge = document.createElement('span');
  badge.className = 'rev-badge';
  badge.textContent = cleanLabel;
  const pathSpan = document.createElement('span');
  pathSpan.className = 'rev-path';
  pathSpan.textContent = filePath;
  container.replaceChildren(icon, badge, pathSpan);
  container.title = `${rawLabel} — ${filePath}`;
}

function updateStats(): void {
  const statsEl = element('diff-stats');
  if (!changes.length) {
    statsEl.replaceChildren();
    return;
  }
  const { added, deleted } = countDiffStats(changes);
  const nodes: HTMLElement[] = [];
  if (added > 0) {
    const addSpan = document.createElement('span');
    addSpan.className = 'stat-add';
    addSpan.textContent = `+${added}`;
    nodes.push(addSpan);
  }
  if (deleted > 0) {
    const delSpan = document.createElement('span');
    delSpan.className = 'stat-del';
    delSpan.textContent = `−${deleted}`;
    nodes.push(delSpan);
  }
  statsEl.replaceChildren(...nodes);
}

/** 把当前勾选状态同步给 Commit 视图，并附带仅含所选更改的文件文本。 */
function publishCommitSelection(): void {
  if (!data?.canCommit || !commitSelections || !changes.length) return;
  const summary = summarizeCommitSelection(changes, commitSelections);
  const state = commitStateFromSelections(changes, commitSelections);
  const selections = serializeCommitSelections(commitSelections);
  data.commitSelection = state === 'partial' ? { state, selections } : { state };
  if (state === 'partial') {
    const { text } = buildCommitText(data.original, data.modified, changes, commitSelections);
    vscode.postMessage({ type: 'selectionChanged', id: requestId, state, selections, summary, text });
  } else {
    vscode.postMessage({ type: 'selectionChanged', id: requestId, state, selections, summary });
  }
}

/** 应用来自 Commit 视图的文件级勾选状态；旧的部分选择失效时回退为全选并通知同步。 */
function applyCommitSelectionState(
  state: CommitCheckState,
  serialized?: readonly SerializedChangeSelection[],
): void {
  if (!data?.canCommit) return;
  if (state === 'partial' && (!serialized || serialized.length !== changes.length)) {
    commitSelections = changes.map(() => null);
    data.commitSelection = { state: 'checked' };
    if (changes.length > 0) {
      const summary = summarizeCommitSelection(changes, commitSelections);
      vscode.postMessage({
        type: 'selectionChanged',
        id: requestId,
        state: 'checked',
        selections: serializeCommitSelections(commitSelections),
        summary,
      });
    }
  } else {
    commitSelections = selectionsFromCommitState(changes, state, serialized);
    data.commitSelection = state === 'partial' && serialized
      ? { state, selections: serialized.map((entry) => entry === null ? null : [...entry]) }
      : { state };
  }
  decorate();
  updateCounter();
  scheduleDraw();
}

function updateCounter(): void {
  element('counter').textContent = data
    ? `${data.index + 1}/${data.total} 文件 · ${changes.length ? Math.max(0, selected + 1) : 0}/${changes.length} 更改`
    : '';
}

function isDirty(): boolean {
  return editable && Boolean(rightModel) && rightModel!.getValue() !== savedText;
}

/** 更新右侧编辑态与工具栏保存按钮（未保存时高亮，保存中禁用）。 */
function updateSaveState(): void {
  const dirty = isDirty();
  document.body.classList.toggle('diff-editable', editable);
  // 仅可编辑（工作区文件）时中间通道的覆盖按钮可被辅助技术访问
  if (editable) bridgeEl.removeAttribute('aria-hidden');
  else bridgeEl.setAttribute('aria-hidden', 'true');
  element('right-title').classList.toggle('dirty', dirty);
  if (!saveButton) return;
  saveButton.hidden = !editable;
  saveButton.disabled = !dirty || saving || loading;
  saveButton.classList.toggle('dirty', dirty && !saving);
  saveButton.textContent = saving ? '保存中…' : '保存';
}

function requestSave(): void {
  if (!data || !editable || loading || !rightModel || saving) return;
  const text = rightModel.getValue();
  if (text === savedText) return;
  saving = true;
  lastSaveText = text;
  updateSaveState();
  vscode.postMessage({ type: 'save', id: requestId, text });
}

/** 立即把当前右侧文本作为草稿发给扩展，避免 Webview 隐藏销毁时丢失未保存编辑。 */
function flushDraft(): void {
  if (!data || !editable || !rightModel) return;
  vscode.postMessage({ type: 'draft', id: requestId, text: rightModel.getValue() });
}

function scheduleEditDiff(): void {
  editDiffPending = true;
  clearTimeout(editDiffTimer);
  editDiffTimer = setTimeout(() => {
    editDiffTimer = undefined;
    void recalculateEdited();
  }, 180);
}

/** 右侧编辑后静默重算差异，保留光标、滚动与当前选中块，不显示加载遮罩。 */
async function recalculateEdited(): Promise<void> {
  const current = data;
  if (!current || !editable || loading || !leftModel || !rightModel) {
    applyingChange = false;
    editDiffPending = false;
    return;
  }
  const originalText = leftModel.getValue();
  const modifiedText = rightModel.getValue();
  current.modified = modifiedText;
  // 同步草稿到扩展内存，Webview 因切走标签页被销毁后再次打开还能恢复未保存的编辑
  vscode.postMessage({ type: 'draft', id: current.id, text: modifiedText });
  const generation = ++computation;
  const diffId = ++editDiffSeq;
  try {
    let worker = diffWorker;
    if (!worker) {
      worker = await localWorker('diff');
      if (generation !== computation || data !== current || loading) {
        worker.terminate();
        activeWorkers.delete(worker);
        applyingChange = false;
        editDiffPending = false;
        return;
      }
      diffWorker = worker;
    }
    worker.onerror = () => {
      if (generation !== computation) return;
      applyingChange = false;
      editDiffPending = false;
      showNotice('差异计算失败，可保存后重新打开对比页。');
    };
    worker.onmessage = (event: MessageEvent<DiffWorkerResult>) => {
      if (generation !== computation || data !== current || event.data.id !== diffId) return;
      applyingChange = false;
      editDiffPending = false;
      if (event.data.error) {
        showNotice(event.data.error);
        scheduleDraw();
        return;
      }
      changes = event.data.changes;
      inlineChanges = event.data.inline ?? [];
      selected = Math.max(-1, Math.min(selected, changes.length - 1));
      hovered = -1;
      if (current.canCommit) {
        // 编辑可能增删变更块：块数变化后原按块 / 按行选择失效，回退全选并同步 Commit 视图
        if (!commitSelections || commitSelections.length !== changes.length) {
          commitSelections = changes.map(() => null);
          current.commitSelection = { state: 'checked' };
        }
      }
      decorate();
      drawLeftRuler();
      updateStats();
      updateCounter();
      scheduleDraw();
      persist();
      if (current.canCommit) publishCommitSelection();
    };
    const message: DiffWorkerRequest = {
      id: diffId,
      original: originalText,
      modified: modifiedText,
      ignoreWhitespace: state.ignoreWhitespace,
    };
    worker.postMessage(message);
  } catch (error) {
    applyingChange = false;
    editDiffPending = false;
    showNotice(error instanceof Error ? error.message : String(error));
  }
}

function reveal(index: number): void {
  if (!changes.length) return;
  const targetIndex = Math.max(0, Math.min(changes.length - 1, index));
  const change = changes[targetIndex];
  syncing = true;
  for (const [editor, start, end] of [
    [original, change.originalStart, change.originalEnd],
    [modified, change.modifiedStart, change.modifiedEnd],
  ] as const) {
    const line = Math.min(editor.getModel()!.getLineCount(), start + 1);
    const blockHeight = Math.max(1, end - start) * editor.getOption(monaco.editor.EditorOption.lineHeight);
    const offset = Math.max(24, (editor.getLayoutInfo().height - Math.min(blockHeight, editor.getLayoutInfo().height / 2)) / 2);
    editor.setPosition({ lineNumber: line, column: 1 });
    editor.setScrollTop(Math.max(0, topAt(editor, start) - offset), monaco.editor.ScrollType.Immediate);
  }
  syncing = false;
  selected = targetIndex;
  decorateSelected();
  updateCounter();
  scheduleDraw();
  persist();
  vscode.postMessage({ type: 'position', id: requestId, selected });
}

function navigate(delta: -1 | 1): void {
  if (!data || loading || awaitingAdjacent) return;
  const line = (lastSide === 'original' ? original : modified).getPosition()!.lineNumber - 1;
  const index = adjacentChangeIndex(changes, selected, line, lastSide === 'original', delta);
  if (index >= 0 && index < changes.length) reveal(index);
  else {
    if (editable && isDirty()) {
      showNotice('当前文件有未保存的修改，请先保存（Ctrl+S）再切换文件。');
      return;
    }
    awaitingAdjacent = true;
    vscode.postMessage({ type: 'adjacent', id: data.id, delta });
  }
}

async function calculate(edge?: 'first' | 'last'): Promise<void> {
  const current = data;
  if (!current) return;
  const saved = state.views[current.key];
  const generation = ++computation;
  if (diffWorker) { diffWorker.terminate(); activeWorkers.delete(diffWorker); diffWorker = undefined; }
  loading = true;
  clearTimeout(editDiffTimer);
  editDiffTimer = undefined;
  pendingEditRecalc = false;
  applyingChange = false;
  editDiffPending = false;
  commitSelections = undefined;
  element('loading').hidden = false;
  scheduleDraw();
  try {
    const worker = await localWorker('diff');
    if (generation !== computation) { worker.terminate(); activeWorkers.delete(worker); return; }
    diffWorker = worker;
    worker.onerror = () => {
      if (generation !== computation) return;
      loading = true;
      showNotice('差异计算失败，可使用「原生对比」继续查看。');
    };
    worker.onmessage = (event: MessageEvent<DiffWorkerResult>) => {
      if (generation !== computation || event.data.id !== current.id) return;
      element('loading').hidden = true;
      if (event.data.error) { showNotice(event.data.error); return; }
      changes = event.data.changes;
      inlineChanges = event.data.inline ?? [];
      let notifyInitialFallback = false;
      if (current.canCommit) {
        const initial = pendingCommitState ?? current.commitSelection;
        pendingCommitState = undefined;
        const initialState = initial?.state ?? 'checked';
        if (initialState === 'partial' && (!initial?.selections || initial.selections.length !== changes.length)) {
          // 文件内容或差异块数量已变化，旧的按块 / 按行选择不再适用：回退全选并同步 Commit 视图
          commitSelections = changes.map(() => null);
          current.commitSelection = { state: 'checked' };
          notifyInitialFallback = changes.length > 0;
        } else {
          commitSelections = selectionsFromCommitState(changes, initialState, initial?.selections);
          current.commitSelection = initialState === 'partial' && initial?.selections
            ? {
                state: initialState,
                selections: initial.selections.map((entry) => entry === null ? null : [...entry]),
              }
            : { state: initialState };
        }
      } else {
        commitSelections = undefined;
      }
      decorate();
      drawLeftRuler();
      updateStats();
      const revealEdge = pendingEdge ?? edge;
      pendingEdge = undefined;
      if (!revealEdge && saved) {
        syncing = true;
        original.restoreViewState(saved.original);
        modified.restoreViewState(saved.modified);
        syncing = false;
        selected = Math.max(-1, Math.min(saved.selected, changes.length - 1));
        decorateSelected();
      } else {
        reveal(revealEdge === 'last' ? changes.length - 1 : 0);
      }
      loading = false;
      awaitingAdjacent = false;
      updateCounter();
      updateSaveState();
      if (editable) {
        if (rightModel && data && data.modified !== rightModel.getValue()) data.modified = rightModel.getValue();
        if (pendingEditRecalc) {
          pendingEditRecalc = false;
          scheduleEditDiff();
        }
      }
      scheduleDraw();
      persist();
      if (notifyInitialFallback) publishCommitSelection();
      if (!changes.length) showNotice(state.ignoreWhitespace ? '忽略空白后没有差异。' : '两个版本没有差异。');
      vscode.postMessage({ type: 'rendered', id: current.id, changes: changes.length, selected });
    };
    const message: DiffWorkerRequest = {
      id: current.id,
      original: current.original,
      modified: current.modified,
      ignoreWhitespace: state.ignoreWhitespace,
    };
    worker.postMessage(message);
  } catch (error) {
    if (generation !== computation) return;
    showNotice(error instanceof Error ? error.message : String(error));
    vscode.postMessage({ type: 'error', id: current.id, message: String(error) });
  }
}

function showNotice(message: string, duration = 6000): void {
  awaitingAdjacent = false;
  element('loading').hidden = true;
  element('notice').textContent = message;
  element('notice').hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { element('notice').hidden = true; }, duration);
}

function layout(): void {
  updateGutterMetrics();
  original.layout();
  modified.layout();
  drawLeftRuler();
  scheduleDraw();
}

const resizeObserver = new ResizeObserver(layout);
resizeObserver.observe(element('diff-body'));

function isChangeInView(index: number): boolean {
  const change = changes[index];
  if (!change) return false;
  const check = (editor: monaco.editor.IStandaloneCodeEditor, start: number, end: number) => {
    const top = editor.getScrollTop();
    const height = editor.getLayoutInfo().height;
    const yTop = topAt(editor, start);
    const yBot = topAt(editor, Math.max(start + 1, end));
    return yTop >= top + 8 && yBot <= top + height - 8;
  };
  return check(original, change.originalStart, change.originalEnd)
    && check(modified, change.modifiedStart, change.modifiedEnd);
}

// 悬停/点击中央贝塞尔连线：两侧行号带联动高亮；已在视野内时原地选中不跳屏，否则平滑定位
function setHovered(index: number): void {
  if (index === hovered) return;
  hovered = index;
  scheduleDraw();
}
connectionsSvg.addEventListener('pointermove', event => {
  const target = (event.target as Element | null)?.closest('.diff-link') as SVGGElement | null;
  const idx = target?.dataset.index ? Number(target.dataset.index) : -1;
  setHovered(Number.isInteger(idx) && idx >= 0 && idx < changes.length ? idx : -1);
});
connectionsSvg.addEventListener('pointerleave', () => setHovered(-1));
connectionsSvg.addEventListener('click', event => {
  const target = (event.target as Element | null)?.closest('.diff-link') as SVGGElement | null;
  if (!target?.dataset.index) return;
  const idx = Number(target.dataset.index);
  if (!Number.isInteger(idx) || idx < 0 || idx >= changes.length) return;
  if (isChangeInView(idx)) {
    selected = idx;
    decorateSelected();
    updateCounter();
    scheduleDraw();
    persist();
    vscode.postMessage({ type: 'position', id: requestId, selected });
  } else {
    reveal(idx);
  }
});

// 点击中央行号定位对应行
function bindGutterInteractions(gutter: HTMLElement, editor: monaco.editor.IStandaloneCodeEditor, side: 'original' | 'modified'): void {
  gutter.addEventListener('click', event => {
    const model = editor.getModel();
    if (!model) return;
    const rect = gutter.getBoundingClientRect();
    const y = event.clientY - rect.top + editor.getScrollTop() - editor.getTopForLineNumber(1);
    const lineHeight = editor.getOption(monaco.editor.EditorOption.lineHeight);
    const lineNumber = Math.max(1, Math.min(model.getLineCount(), Math.floor(y / lineHeight) + 1));
    lastSide = side;
    editor.focus();
    editor.setPosition({ lineNumber, column: 1 });
    const idx = changeAtLine(changes, lineNumber - 1, side === 'original');
    if (idx !== selected) {
      selected = idx;
      decorateSelected();
      updateCounter();
    }
    scheduleDraw();
  });
  gutter.addEventListener('wheel', event => {
    event.preventDefault();
    editor.setScrollTop(Math.max(0, editor.getScrollTop() + event.deltaY), monaco.editor.ScrollType.Immediate);
  }, { passive: false });
}
bindGutterInteractions(leftGutterEl, original, 'original');
bindGutterInteractions(rightGutterEl, modified, 'modified');
bridgeEl.addEventListener('wheel', event => {
  event.preventDefault();
  const driver = lastSide === 'original' ? original : modified;
  driver.setScrollTop(Math.max(0, driver.getScrollTop() + event.deltaY), monaco.editor.ScrollType.Immediate);
}, { passive: false });

// 左侧外缘纤细概览条支持点击与拖拽快速滚动
let draggingRuler = false;
function scrubLeftRuler(clientY: number): void {
  const rect = leftRulerEl.getBoundingClientRect();
  if (!rect.height) return;
  const ratio = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
  const layoutHeight = original.getLayoutInfo().height;
  const maxScroll = Math.max(0, original.getScrollHeight() - layoutHeight);
  original.setScrollTop(Math.round(ratio * maxScroll), monaco.editor.ScrollType.Immediate);
}
leftRulerEl.addEventListener('pointerdown', event => {
  draggingRuler = true;
  leftRulerEl.classList.add('dragging');
  leftRulerEl.setPointerCapture(event.pointerId);
  scrubLeftRuler(event.clientY);
});
leftRulerEl.addEventListener('pointermove', event => {
  if (draggingRuler) scrubLeftRuler(event.clientY);
});
const endRulerDrag = (event: PointerEvent) => {
  if (!draggingRuler) return;
  draggingRuler = false;
  leftRulerEl.classList.remove('dragging');
  if (leftRulerEl.hasPointerCapture(event.pointerId)) leftRulerEl.releasePointerCapture(event.pointerId);
};
leftRulerEl.addEventListener('pointerup', endRulerDrag);
leftRulerEl.addEventListener('pointercancel', endRulerDrag);

element('previous').onclick = () => navigate(-1);
element('next').onclick = () => navigate(1);
element('sync').setAttribute('aria-pressed', String(state.sync));
element('whitespace').setAttribute('aria-pressed', String(state.ignoreWhitespace));
element('sync').onclick = () => {
  state.sync = !state.sync;
  element('sync').setAttribute('aria-pressed', String(state.sync));
  syncScroll(lastSide === 'original' ? original : modified, lastSide === 'original' ? modified : original, lastSide === 'original');
  persist();
};
element('whitespace').onclick = () => {
  if (loading || awaitingAdjacent) return;
  state.ignoreWhitespace = !state.ignoreWhitespace;
  element('whitespace').setAttribute('aria-pressed', String(state.ignoreWhitespace));
  saveView();
  persist();
  void calculate();
};
function openSource(): void {
  if (!data || loading || awaitingAdjacent) return;
  const rawLine = (lastSide === 'original' ? original : modified).getPosition()!.lineNumber - 1;
  // 在左侧旧版本里按 F4 时，按当前差异映射换算到对应的新版本/工作区行号
  const line = lastSide === 'original'
    ? Math.max(0, Math.floor(mapDiffLine(changes, rawLine, true)))
    : rawLine;
  vscode.postMessage({ type: 'source', id: data.id, side: lastSide, line });
}

element('native').onclick = () => { vscode.postMessage({ type: 'native', id: requestId }); };
element('source').onclick = openSource;
saveButton?.addEventListener('click', () => requestSave());
document.addEventListener('keydown', event => {
  if (event.key === 'F7' || (event.key === 'F5' && event.altKey)) {
    event.preventDefault();
    event.stopPropagation();
    navigate(event.shiftKey ? -1 : 1);
  } else if (event.key === 'F4' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
    event.preventDefault();
    event.stopPropagation();
    openSource();
  } else if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && (event.key === 's' || event.key === 'S')) {
    if (!editable) return;
    event.preventDefault();
    event.stopPropagation();
    requestSave();
  }
}, true);

window.addEventListener('message', (event: MessageEvent<IdeaDiffToWebview>) => {
  const message = event.data;
  if (message.type !== 'loading' && message.type !== 'settings' && message.type !== 'theme' && message.id !== requestId) return;
  switch (message.type) {
    case 'loading':
      if (message.id < requestId) return;
      requestId = message.id;
      pendingEdge = undefined;
      awaitingAdjacent = false;
      saveView();
      ++computation;
      if (diffWorker) { diffWorker.terminate(); activeWorkers.delete(diffWorker); diffWorker = undefined; }
      loading = true;
      element('loading').hidden = false;
      leftDecorations.clear();
      rightDecorations.clear();
      leftSelectedDecorations.clear();
      rightSelectedDecorations.clear();
      changes = [];
      inlineChanges = [];
      selected = -1;
      hovered = -1;
      commitSelections = undefined;
      pendingCommitState = undefined;
      editable = false;
      savedText = '';
      lastSaveText = undefined;
      saving = false;
      pendingEditRecalc = false;
      applyingChange = false;
      editDiffPending = false;
      clearTimeout(editDiffTimer);
      editDiffTimer = undefined;
      modified.updateOptions({ readOnly: true, domReadOnly: true });
      document.body.classList.remove('can-commit');
      syncCommitAccessibility();
      updateSaveState();
      element('counter').textContent = '';
      element('diff-stats').replaceChildren();
      element('notice').hidden = true;
      drawLeftRuler();
      scheduleDraw();
      setFileName(message.filePath);
      break;
    case 'content': {
      requestId = message.id;
      saveView();
      loading = true;
      const isSame = data?.key === message.key;
      data = message;
      changes = [];
      inlineChanges = [];
      selected = -1;
      hovered = -1;
      commitSelections = undefined;
      pendingCommitState = message.commitSelection
        ? { state: message.commitSelection.state, selections: message.commitSelection.selections }
        : undefined;
      document.body.classList.toggle('can-commit', Boolean(message.canCommit));
      syncCommitAccessibility();
      syncing = true;
      if (isSame && leftModel && rightModel) {
        if (leftModel.getValue() !== message.original) leftModel.setValue(message.original);
        if (rightModel.getValue() !== message.modified) rightModel.setValue(message.modified);
      } else {
        const oldLeft = leftModel;
        const oldRight = rightModel;
        leftModel = monaco.editor.createModel(message.original, message.language);
        rightModel = monaco.editor.createModel(message.modified, message.language);
        original.setModel(leftModel);
        modified.setModel(rightModel);
        oldLeft?.dispose();
        oldRight?.dispose();
      }
      leftModel.updateOptions({ tabSize: message.settings.tabSize, insertSpaces: message.settings.insertSpaces });
      rightModel.updateOptions({ tabSize: message.settings.tabSize, insertSpaces: message.settings.insertSpaces });
      syncing = false;
      original.updateOptions(message.settings);
      modified.updateOptions(message.settings);
      editable = Boolean(message.editable);
      savedText = message.savedModified ?? message.modified;
      lastSaveText = undefined;
      saving = false;
      pendingEditRecalc = false;
      applyingChange = false;
      editDiffPending = false;
      clearTimeout(editDiffTimer);
      editDiffTimer = undefined;
      modified.updateOptions({ readOnly: !editable, domReadOnly: !editable });
      setFileName(message.filePath);
      setRevisionHeading(element('left-title'), message.leftLabel, message.filePath);
      setRevisionHeading(element('right-title'), message.rightLabel, message.filePath);
      element('notice').hidden = true;
      updateSaveState();
      layout();
      void calculate(message.edge ?? (state.views[message.key] ? undefined : 'first'));
      break;
    }
    case 'settings':
      original.updateOptions(message.settings);
      modified.updateOptions(message.settings);
      leftModel?.updateOptions({ tabSize: message.settings.tabSize, insertSpaces: message.settings.insertSpaces });
      rightModel?.updateOptions({ tabSize: message.settings.tabSize, insertSpaces: message.settings.insertSpaces });
      layout();
      break;
    case 'navigate':
      navigate(message.delta);
      break;
    case 'jumpToSource':
      openSource();
      break;
    case 'reveal':
      if (loading) pendingEdge = message.edge;
      else reveal(message.edge === 'last' ? changes.length - 1 : 0);
      break;
    case 'notice':
      showNotice(message.message);
      break;
    case 'commitSelection': {
      pendingCommitState = { state: message.state, selections: message.selections };
      if (data) data.commitSelection = pendingCommitState;
      if (!loading && data?.canCommit && changes.length) {
        applyCommitSelectionState(message.state, message.selections);
      }
      break;
    }
    case 'committed':
      if (data) data.canCommit = false;
      commitSelections = undefined;
      document.body.classList.remove('can-commit');
      syncCommitAccessibility();
      if (!loading) decorate();
      updateCounter();
      layout();
      break;
    case 'saveResult': {
      saving = false;
      if (message.ok) {
        savedText = lastSaveText ?? savedText;
        lastSaveText = undefined;
        updateSaveState();
        showNotice('已保存。', 1400);
      } else {
        lastSaveText = undefined;
        updateSaveState();
        showNotice(message.message || '保存失败。');
      }
      break;
    }
    case 'theme':
      themeRules = message.rules;
      applyTheme();
      break;
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushDraft();
});

window.addEventListener('pagehide', () => {
  flushDraft();
  saveView();
  vscode.setState(state);
  closed = true;
  ++computation;
  clearTimeout(persistTimer);
  clearTimeout(noticeTimer);
  clearTimeout(editDiffTimer);
  cancelAnimationFrame(frame);
  resizeObserver.disconnect();
  themeObserver.disconnect();
  for (const worker of activeWorkers) worker.terminate();
  for (const url of workerUrls.values()) void url.then(value => URL.revokeObjectURL(value));
  original.dispose();
  modified.dispose();
  leftModel?.dispose();
  rightModel?.dispose();
});

layout();
vscode.postMessage({ type: 'ready' });
