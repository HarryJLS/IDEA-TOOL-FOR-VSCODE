import * as monaco from 'monaco-editor/esm/vs/editor/editor.api';
import 'monaco-editor/esm/vs/editor/contrib/clipboard/browser/clipboard.js';
import 'monaco-editor/esm/vs/editor/contrib/find/browser/findController.js';
import 'monaco-editor/esm/vs/editor/contrib/wordOperations/browser/wordOperations.js';
import 'monaco-editor/esm/vs/editor/contrib/hover/browser/hoverContribution.js';
import 'monaco-editor/esm/vs/editor/contrib/bracketMatching/browser/bracketMatching.js';
import 'monaco-editor/esm/vs/editor/browser/coreCommands.js';
import 'monaco-editor/esm/vs/basic-languages/monaco.contribution.js';
import 'monaco-editor/esm/vs/base/browser/ui/codicons/codicon/codicon.css';
import type { DiffChange, DiffWorkerRequest, DiffWorkerResult, IdeaDiffData, IdeaDiffFromWebview, IdeaDiffToWebview } from '../diffTypes';
import { adjacentChangeIndex, changeAtLine, mapDiffLine, visibleDiffChanges } from './diffLayout';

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
let selected = -1;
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
const options: monaco.editor.IStandaloneEditorConstructionOptions = {
  readOnly: true, domReadOnly: true, automaticLayout: false, minimap: { enabled: false },
  scrollBeyondLastLine: true, smoothScrolling: false, wordWrap: 'off', folding: false,
  glyphMargin: false, lineNumbers: 'on', lineNumbersMinChars: 3, renderLineHighlight: 'line',
  renderValidationDecorations: 'off', occurrencesHighlight: 'off', selectionHighlight: true,
  contextmenu: true, fixedOverflowWidgets: true, links: false, padding: { top: 8, bottom: 8 },
  scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10, useShadows: false },
  overviewRulerLanes: 1, hideCursorInOverviewRuler: true, stickyScroll: { enabled: false },
};
const original = monaco.editor.create(element('original'), options);
const modified = monaco.editor.create(element('modified'), options);
const leftDecorations = original.createDecorationsCollection();
const rightDecorations = modified.createDecorationsCollection();

/** 扩展侧下发的当前 VS Code 主题语法配色；为空时回退到 Monaco 内置主题的 token 颜色。 */
let themeRules: monaco.editor.ITokenThemeRule[] = [];

function applyTheme(): void {
  const style = getComputedStyle(document.body);
  const color = (name: string, fallback: string) => style.getPropertyValue(`--vscode-${name}`).trim() || fallback;
  const light = document.body.classList.contains('vscode-light') || document.body.classList.contains('vscode-high-contrast-light');
  const highContrast = document.body.classList.contains('vscode-high-contrast');
  monaco.editor.defineTheme('idea-vscode', {
    base: highContrast ? 'hc-black' : document.body.classList.contains('vscode-high-contrast-light') ? 'hc-light' : light ? 'vs' : 'vs-dark', inherit: true, rules: themeRules,
    colors: {
      'editor.background': color('editor-background', light ? '#ffffff' : '#1e1e1e'),
      'editor.foreground': color('editor-foreground', light ? '#333333' : '#d4d4d4'),
      'editorLineNumber.foreground': color('editorLineNumber-foreground', '#858585'),
      'editorLineNumber.activeForeground': color('editorLineNumber-activeForeground', light ? '#333333' : '#c6c6c6'),
      'editor.selectionBackground': color('editor-selectionBackground', light ? '#add6ff' : '#264f78'),
      'editor.inactiveSelectionBackground': color('editor-inactiveSelectionBackground', light ? '#e5ebf1' : '#3a3d41'),
      'editorCursor.foreground': color('editorCursor-foreground', light ? '#000000' : '#ffffff'),
      'editor.lineHighlightBackground': color('editor-lineHighlightBackground', '#00000000'),
      'editor.lineHighlightBorder': color('editor-lineHighlightBorder', '#00000000'),
      'editorWidget.background': color('editorWidget-background', light ? '#f3f3f3' : '#252526'),
      'editorWidget.border': color('editorWidget-border', '#454545'),
      'editor.findMatchBackground': color('editor-findMatchBackground', '#515c6a'),
      'scrollbarSlider.background': color('scrollbarSlider-background', '#79797966'),
      'scrollbarSlider.hoverBackground': color('scrollbarSlider-hoverBackground', '#646464b3'),
      'scrollbarSlider.activeBackground': color('scrollbarSlider-activeBackground', '#bfbfbf66'),
      'editorOverviewRuler.border': '#00000000',
    },
  });
  monaco.editor.setTheme('idea-vscode');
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
  scheduleDraw(); persist();
});
modified.onDidScrollChange(event => {
  if (event.scrollTopChanged) syncScroll(modified, original, false);
  scheduleDraw(); persist();
});
original.onDidFocusEditorText(() => { lastSide = 'original'; });
modified.onDidFocusEditorText(() => { lastSide = 'modified'; });
for (const [editor, side] of [[original, 'original'], [modified, 'modified']] as const) {
  editor.onDidChangeCursorPosition(event => {
    if (loading || syncing || event.source === 'api' || !editor.hasTextFocus()) return;
    const line = event.position.lineNumber - 1;
    const index = changeAtLine(changes, line, side === 'original');
    if (index !== selected) { selected = index; updateCounter(); scheduleDraw(); }
    persist();
  });
}

function scheduleDraw(): void {
  if (!frame) frame = requestAnimationFrame(drawConnections);
}
function drawConnections(): void {
  frame = 0;
  const svg = document.getElementById('connections')! as unknown as SVGSVGElement;
  const width = element('bridge').clientWidth;
  const height = element('bridge').clientHeight;
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  const leftTop = original.getScrollTop();
  const rightTop = modified.getScrollTop();
  const visible = visibleDiffChanges(changes,
    lineAt(original, leftTop) - 1, lineAt(original, leftTop + height) + 1,
    lineAt(modified, rightTop) - 1, lineAt(modified, rightTop + height) + 1);
  const fragment = document.createDocumentFragment();
  for (const index of visible) {
    const change = changes[index];
    // 超出屏幕的坐标裁到有限范围，保持 SVG 的数字稳定且避免巨型路径。
    const bound = (value: number) => Math.max(-height, Math.min(2 * height, value));
    const a = bound(topAt(original, change.originalStart) - leftTop);
    const b = bound(topAt(original, change.originalEnd) - leftTop);
    const c = bound(topAt(modified, change.modifiedStart) - rightTop);
    const d = bound(topAt(modified, change.modifiedEnd) - rightTop);
    const kind = change.originalStart === change.originalEnd ? 'inserted'
      : change.modifiedStart === change.modifiedEnd ? 'deleted' : 'changed';
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', `M0 ${a} C${width / 2} ${a} ${width / 2} ${c} ${width} ${c} L${width} ${d} C${width / 2} ${d} ${width / 2} ${b} 0 ${b} Z`);
    path.setAttribute('class', `${kind}${index === selected ? ' selected' : ''}`);
    fragment.appendChild(path);
  }
  svg.replaceChildren(fragment);
}

function decorate(): void {
  const forSide = (isOriginal: boolean): monaco.editor.IModelDeltaDecoration[] => changes.map(change => {
    const start = isOriginal ? change.originalStart : change.modifiedStart;
    const end = isOriginal ? change.originalEnd : change.modifiedEnd;
    const model = isOriginal ? leftModel! : rightModel!;
    const line = Math.min(model.getLineCount(), start + 1);
    const empty = start === end;
    const kind = change.originalStart === change.originalEnd ? 'inserted'
      : change.modifiedStart === change.modifiedEnd ? 'deleted' : 'changed';
    return {
      range: new monaco.Range(line, 1, empty ? line : Math.min(model.getLineCount(), end), 1),
      options: {
        isWholeLine: true, className: empty ? `diff-anchor ${kind}${start >= model.getLineCount() ? ' at-end' : ''}` : `diff-block ${kind}`,
        linesDecorationsClassName: `diff-gutter ${kind}`,
        overviewRuler: { color: kind === 'inserted' ? '#73c991' : kind === 'deleted' ? '#f14c4c' : '#569cd6', position: monaco.editor.OverviewRulerLane.Full },
        stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
      },
    };
  });
  leftDecorations.set(forSide(true));
  rightDecorations.set(forSide(false));
}

function updateCounter(): void {
  element('counter').textContent = data
    ? `${data.index + 1}/${data.total} 文件 · ${changes.length ? Math.max(0, selected + 1) : 0}/${changes.length} 更改` : '';
}
function reveal(index: number): void {
  if (!changes.length) return;
  const targetIndex = Math.max(0, Math.min(changes.length - 1, index));
  const change = changes[targetIndex];
  syncing = true;
  for (const [editor, start, end] of [[original, change.originalStart, change.originalEnd], [modified, change.modifiedStart, change.modifiedEnd]] as const) {
    const line = Math.min(editor.getModel()!.getLineCount(), start + 1);
    const blockHeight = Math.max(1, end - start) * editor.getOption(monaco.editor.EditorOption.lineHeight);
    const offset = Math.max(24, (editor.getLayoutInfo().height - Math.min(blockHeight, editor.getLayoutInfo().height / 2)) / 2);
    editor.setPosition({ lineNumber: line, column: 1 });
    editor.setScrollTop(Math.max(0, topAt(editor, start) - offset), monaco.editor.ScrollType.Immediate);
  }
  syncing = false;
  selected = targetIndex;
  updateCounter(); scheduleDraw(); persist();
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
      decorate();
      const revealEdge = pendingEdge ?? edge;
      pendingEdge = undefined;
      if (!revealEdge && saved) {
        syncing = true;
        original.restoreViewState(saved.original); modified.restoreViewState(saved.modified);
        syncing = false;
        selected = Math.max(-1, Math.min(saved.selected, changes.length - 1));
      } else reveal(revealEdge === 'last' ? changes.length - 1 : 0);
      loading = false;
      awaitingAdjacent = false;
      updateCounter(); scheduleDraw();
      persist();
      if (!changes.length) showNotice(state.ignoreWhitespace ? '忽略空白后没有差异。' : '两个版本没有差异。');
      vscode.postMessage({ type: 'rendered', id: current.id, changes: changes.length, selected });
    };
    const message: DiffWorkerRequest = { id: current.id, original: current.original, modified: current.modified, ignoreWhitespace: state.ignoreWhitespace };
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
  original.layout(); modified.layout(); scheduleDraw();
}
const resizeObserver = new ResizeObserver(layout);
resizeObserver.observe(element('diff-body'));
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
  saveView(); persist(); void calculate();
};
element('native').onclick = () => { vscode.postMessage({ type: 'native', id: requestId }); };
element('source').onclick = () => {
  if (data && !loading && !awaitingAdjacent) vscode.postMessage({ type: 'source', id: data.id, side: lastSide,
    line: (lastSide === 'original' ? original : modified).getPosition()!.lineNumber - 1 });
};
document.addEventListener('keydown', event => {
  if (event.key === 'F7' || (event.key === 'F5' && event.altKey)) {
    event.preventDefault(); event.stopPropagation(); navigate(event.shiftKey ? -1 : 1);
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
      saveView(); ++computation;
      if (diffWorker) { diffWorker.terminate(); activeWorkers.delete(diffWorker); diffWorker = undefined; }
      loading = true; element('loading').hidden = false;
      leftDecorations.clear(); rightDecorations.clear();
      changes = []; selected = -1;
      element('counter').textContent = '';
      element('notice').hidden = true;
      scheduleDraw();
      element('file-name').textContent = message.filePath;
      break;
    case 'content': {
      requestId = message.id;
      saveView();
      loading = true;
      const isSame = data?.key === message.key;
      data = message;
      changes = []; selected = -1;
      syncing = true;
      if (isSame && leftModel && rightModel) {
        if (leftModel.getValue() !== message.original) leftModel.setValue(message.original);
        if (rightModel.getValue() !== message.modified) rightModel.setValue(message.modified);
      } else {
        const oldLeft = leftModel; const oldRight = rightModel;
        leftModel = monaco.editor.createModel(message.original, message.language);
        rightModel = monaco.editor.createModel(message.modified, message.language);
        original.setModel(leftModel); modified.setModel(rightModel);
        oldLeft?.dispose(); oldRight?.dispose();
      }
      leftModel.updateOptions({ tabSize: message.settings.tabSize, insertSpaces: message.settings.insertSpaces });
      rightModel.updateOptions({ tabSize: message.settings.tabSize, insertSpaces: message.settings.insertSpaces });
      syncing = false;
      original.updateOptions(message.settings); modified.updateOptions(message.settings);
      element('file-name').textContent = message.filePath;
      element('file-name').title = message.filePath;
      element('left-title').textContent = `${message.leftLabel}   ${message.filePath}`;
      element('right-title').textContent = `${message.rightLabel}   ${message.filePath}`;
      element('notice').hidden = true;
      layout();
      void calculate(message.edge ?? (state.views[message.key] ? undefined : 'first'));
      break;
    }
    case 'settings':
      original.updateOptions(message.settings); modified.updateOptions(message.settings);
      leftModel?.updateOptions({ tabSize: message.settings.tabSize, insertSpaces: message.settings.insertSpaces });
      rightModel?.updateOptions({ tabSize: message.settings.tabSize, insertSpaces: message.settings.insertSpaces });
      layout(); break;
    case 'navigate': navigate(message.delta); break;
    case 'reveal':
      if (loading) pendingEdge = message.edge;
      else reveal(message.edge === 'last' ? changes.length - 1 : 0);
      break;
    case 'notice': showNotice(message.message); break;
    case 'theme': themeRules = message.rules; applyTheme(); break;
  }
});
window.addEventListener('pagehide', () => {
  saveView(); vscode.setState(state);
  closed = true; ++computation;
  clearTimeout(persistTimer); clearTimeout(noticeTimer); cancelAnimationFrame(frame);
  resizeObserver.disconnect(); themeObserver.disconnect();
  for (const worker of activeWorkers) worker.terminate();
  for (const url of workerUrls.values()) void url.then(value => URL.revokeObjectURL(value));
  original.dispose(); modified.dispose(); leftModel?.dispose(); rightModel?.dispose();
});
layout();
vscode.postMessage({ type: 'ready' });
