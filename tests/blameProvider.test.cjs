const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadSource } = require('./helpers.cjs');

function harness(style = 2) {
  const listeners = {}, types = [], commands = {}, displayed = new Map(), revealed = [];
  const disposable = { dispose() {} };
  const listen = (name) => (fn) => { listeners[name] = fn; return disposable; };
  class Range { constructor(startLine, startColumn, endLine, endColumn) {
    this.start = { line: startLine, character: startColumn };
    this.end = { line: endLine, character: endColumn };
  } }
  class MarkdownString {
    appendText() { return this; }
    appendMarkdown() { return this; }
  }
  const document = { uri: { scheme: 'file', toString: () => 'file:///repo/code.ts', fsPath: '/repo/code.ts' }, lineCount: 3, version: 1 };
  const options = { lineNumbers: style, lineDecorationsWidth: 10 };
  const editor = { document, selection: { active: { line: 1 } },
    visibleRanges: [new Range(0, 0, 2, 0)], setDecorations(type, values) { displayed.set(type, values); } };
  Object.defineProperty(editor, 'options', {
    get: () => options,
    set() { throw new Error('Blame must never overwrite native editor options'); },
  });
  const vscode = {
    window: { activeTextEditor: editor, visibleTextEditors: [editor],
      createTextEditorDecorationType(options) { const type = { ...disposable, options }; types.push(type); return type; },
      onDidChangeActiveTextEditor: listen('active'), onDidChangeVisibleTextEditors: listen('visible'),
      onDidChangeTextEditorVisibleRanges: listen('ranges'), onDidChangeTextEditorSelection: listen('selection'),
    },
    workspace: { onDidChangeTextDocument: listen('change'), onDidSaveTextDocument: listen('save'),
      onDidCloseTextDocument: listen('close'),
    },
    commands: { registerCommand(name, fn) { commands[name] = fn; return disposable; }, executeCommand() {} },
    ThemeColor: class { constructor(id) { this.id = id; } }, Range, MarkdownString,
    DecorationRangeBehavior: { ClosedClosed: 1 }, OverviewRulerLane: { Left: 1 },
    TextEditorLineNumbersStyle: { Off: 0, On: 1, Relative: 2, Interval: 3 }, TextEditorSelectionChangeKind: { Mouse: 2 },
  };
  const { GitBlameProvider } = loadSource('src/provider/gitBlameProvider.ts', vscode);
  const provider = new GitBlameProvider(async (...args) => revealed.push(args), { appendLine() {} });
  const lines = [0, 1, 2].map((line) => ({ line, hash: line === 1 ? 'b'.repeat(40) : 'a'.repeat(40),
    author: 'Jiangls', date: '2025-06-03', summary: 'message', filename: 'code.ts', uncommitted: false }));
  const session = { document, lines, dateColors: new Map(), version: 1, request: 0, columnWidth: 18, git: { root: '/repo' } };
  provider.sessions.set(document.uri.toString(), session);
  return { provider, session, editor, vscode, listeners, displayed, types, revealed, commands };
}

test('blame preserves native line numbers and gutter on redraw and toggle', async () => {
  const h = harness();
  h.provider.decorate(h.editor, h.session);
  assert.equal(h.editor.options.lineNumbers, 2);
  assert.equal(h.editor.options.lineDecorationsWidth, 10);
  assert.equal(h.displayed.get(h.types[0])[0].renderOptions.before.width, '18ch');
  assert.equal(h.types.length, 1, 'only blame annotations are drawn');
  await h.commands['gitJetLog.toggleBlame']();
  assert.equal(h.editor.options.lineNumbers, 2);
  for (const type of h.types) assert.equal(h.displayed.get(type).length, 0);
  h.provider.dispose();
});

test('revealing commits preserves blame date colors and draws no selection highlights', async () => {
  const h = harness();
  h.session.dateColors.set('2025-06-03', { dark: '#316727', light: '#b4dd9a' });
  h.provider.decorate(h.editor, h.session);
  const annotations = () => JSON.stringify(h.displayed.get(h.types[0]));
  const before = annotations();
  await h.commands['gitJetLog.showBlameCommit']('file:///repo/code.ts', 0);
  assert.equal(h.revealed.length, 1);
  assert.equal(h.revealed[0][1], 'a'.repeat(40));
  assert.equal(h.types.length, 1, 'no code-line or overview-ruler highlights are created');
  assert.equal(annotations(), before);
  const annotation = h.displayed.get(h.types[0])[0].renderOptions;
  assert.equal(annotation.dark.before.backgroundColor, '#316727');
  assert.equal(annotation.light.before.backgroundColor, '#b4dd9a');
  assert.equal(annotation.before.fontWeight, undefined);
  assert.equal(annotation.before.border, undefined);
  assert.equal(h.types[0].options.before.fontWeight, 'normal');
  h.vscode.window.activeTextEditor = undefined;
  h.listeners.active();
  h.listeners.ranges({ textEditor: h.editor });
  assert.equal(annotations(), before);
  await h.commands['gitJetLog.showBlameCommit']('file:///repo/code.ts', 1);
  assert.equal(h.revealed[1][1], 'b'.repeat(40));
  h.provider.decorate(h.editor, h.session);
  assert.equal(annotations(), before);
  h.provider.dispose();
  assert.equal(h.editor.options.lineNumbers, 2);
});

test('repeated mouse clicks and focus switches leave every native line-number mode untouched', async () => {
  for (const style of [0, 1, 2, 3]) {
    const h = harness(style);
    for (let click = 0; click < 12; click++) {
      const line = click % 3;
      h.listeners.selection({ textEditor: h.editor, kind: 2,
        selections: [{ isEmpty: true, active: { line, character: 0 } }] });
      h.vscode.window.activeTextEditor = undefined;
      h.listeners.active();
      h.vscode.window.activeTextEditor = h.editor;
      h.listeners.active();
      h.listeners.visible([h.editor]);
      assert.equal(h.editor.options.lineNumbers, style);
      assert.equal(h.editor.options.lineDecorationsWidth, 10);
    }
    await Promise.resolve();
    assert.equal(h.revealed.length, 12);
    h.editor.options.lineNumbers = style === 1 ? 2 : 1;
    h.provider.decorate(h.editor, h.session);
    h.listeners.close(h.editor.document);
    assert.equal(h.editor.options.lineNumbers, style === 1 ? 2 : 1);
    h.provider.dispose();
  }
});
