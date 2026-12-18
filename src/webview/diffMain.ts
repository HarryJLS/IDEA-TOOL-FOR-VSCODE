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
  DiffChange,
  DiffInlineChange,
  DiffWorkerRequest,
  DiffWorkerResult,
  IdeaDiffData,
  IdeaDiffFromWebview,
  IdeaDiffToWebview,
} from '../diffTypes';
import {
  adjacentChangeIndex,
  changeAtLine,
  countDiffStats,
  diffChangeKind,
  mapDiffLine,
  visibleDiffChanges,
} from './diffLayout';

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
const bridgeEl = element('bridge');
const connectionsSvg = document.getElementById('connections')! as unknown as SVGSVGElement;
const leftRulerEl = element('left-ruler');
const leftRulerCanvas = element<HTMLCanvasElement>('left-ruler-canvas');
const leftRulerThumb = element('left-ruler-thumb');

const leftHunkPool: HTMLDivElement[] = [];
const rightHunkPool: HTMLDivElement[] = [];
const leftLinePool: HTMLDivElement[] = [];
const rightLinePool: HTMLDivElement[] = [];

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

function applyTheme(): void {
  const style = getComputedStyle(document.body);
  const color = (name: string, fallback: string) => style.getPropertyValue(`--vscode-${name}`).trim() || fallback;
  const light = document.body.classList.contains('vscode-light') || document.body.classList.contains('vscode-high-contrast-light');
  const highContrast = document.body.classList.contains('vscode-high-contrast');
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
      'scrollbarSlider.background': color('scrollbarSlider-background', '#79797944'),
      'scrollbarSlider.hoverBackground': color('scrollbarSlider-hoverBackground', '#64646488'),
      'scrollbarSlider.activeBackground': color('scrollbarSlider-activeBackground', '#bfbfbf66'),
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
    const stateCls = `${index === selected ? ' selected' : ''}${index === hovered ? ' hovered' : ''}`;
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
    group.setAttribute('class', `diff-link ${kind}${index === selected ? ' selected' : ''}${index === hovered ? ' hovered' : ''}`);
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
): monaco.editor.IModelDeltaDecoration[] {
  const start = isOriginal ? change.originalStart : change.modifiedStart;
  const end = isOriginal ? change.originalEnd : change.modifiedEnd;
  const lineCount = model.getLineCount();
  const kind = diffChangeKind(change);
  const sel = isSelected ? ' selected' : '';
  const overviewRuler = !isOriginal && palette
    ? { color: palette[kind], position: monaco.editor.OverviewRulerLane.Right }
    : undefined;
  const stickiness = monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges;

  if (start === end) {
    const line = Math.max(1, Math.min(lineCount, start + 1));
    const atEnd = start >= lineCount;
    const cls = `diff-anchor ${kind}${atEnd ? ' at-end' : ''}${sel}`;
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
  const blockCls = `diff-block ${kind}${sel}`;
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
    const edgeCls = `diff-edge-both ${kind}${sel}`;
    result.push({
      range: new monaco.Range(startLine, 1, startLine, 1),
      options: { isWholeLine: true, className: edgeCls, marginClassName: edgeCls, stickiness },
    });
  } else {
    const topCls = `diff-edge-top ${kind}${sel}`;
    const botCls = `diff-edge-bottom ${kind}${sel}`;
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
    for (const change of changes) {
      list.push(...buildHunkDecorations(change, model, isOriginal, false, palette));
    }
    for (const item of inlineChanges) {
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
  const cleanLabel = rawLabel.replace(/\s*·\s*只读$/, '');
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

function updateCounter(): void {
  element('counter').textContent = data
    ? `${data.index + 1}/${data.total} 文件 · ${changes.length ? Math.max(0, selected + 1) : 0}/${changes.length} 更改`
    : '';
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
  element('loading').hidden = false;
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
      scheduleDraw();
      persist();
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

function showNotice(message: string): void {
  awaitingAdjacent = false;
  element('loading').hidden = true;
  element('notice').textContent = message;
  element('notice').hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { element('notice').hidden = true; }, 6000);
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
document.addEventListener('keydown', event => {
  if (event.key === 'F7' || (event.key === 'F5' && event.altKey)) {
    event.preventDefault();
    event.stopPropagation();
    navigate(event.shiftKey ? -1 : 1);
  } else if (event.key === 'F4' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
    event.preventDefault();
    event.stopPropagation();
    openSource();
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
      setFileName(message.filePath);
      setRevisionHeading(element('left-title'), message.leftLabel, message.filePath);
      setRevisionHeading(element('right-title'), message.rightLabel, message.filePath);
      element('notice').hidden = true;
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
    case 'theme':
      themeRules = message.rules;
      applyTheme();
      break;
  }
});

window.addEventListener('pagehide', () => {
  saveView();
  vscode.setState(state);
  closed = true;
  ++computation;
  clearTimeout(persistTimer);
  clearTimeout(noticeTimer);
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
