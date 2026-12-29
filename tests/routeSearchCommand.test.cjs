const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { loadSource } = require('./helpers.cjs');

function event() {
  const listeners = new Set();
  return {
    subscribe: fn => { listeners.add(fn); return { dispose: () => listeners.delete(fn) }; },
    fire: data => { for (const fn of [...listeners]) fn(data); },
  };
}

function setup() {
  const change = event();
  const diskChange = event();
  const files = new Map([['/project/users.ts', "app.get('/api/users/:id', getUser);"]]);
  const counts = { reads: 0, lists: 0, watchers: 0, watcherDisposed: 0 };
  const messages = [];
  const excludes = [];
  const commands = new Map();
  let picker;
  let opened;
  const uri = file => ({ fsPath: file, toString: () => `file://${file}` });
  const vscode = {
    Uri: { file: uri },
    ThemeIcon: class { constructor(id) { this.id = id; } },
    RelativePattern: class { constructor(base, pattern) { this.base = base; this.pattern = pattern; } },
    Range: class { constructor(line) { this.start = { line }; } },
    TextEditorRevealType: { InCenter: 0 },
    CancellationTokenSource: class {
      token = { isCancellationRequested: false };
      cancel() { this.token.isCancellationRequested = true; }
      dispose() {}
    },
    commands: { registerCommand: (id, fn) => { commands.set(id, fn); return { dispose: () => commands.delete(id) }; } },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: uri('/project') }],
      getWorkspaceFolder: value => value.fsPath.startsWith('/project/') ? { uri: uri('/project') } : undefined,
      textDocuments: [],
      getConfiguration: section => ({
        get: (key, fallback) => section === 'search' && key === 'exclude' ? { '**/ignored/**': true, '**/keep/**': false } : fallback,
      }),
      asRelativePath: value => value.fsPath,
      findFiles: async (_include, exclude) => { counts.lists++; excludes.push(exclude); return [...files.keys()].map(uri); },
      fs: {
        stat: async value => ({ mtime: 1, size: files.get(value.fsPath).length }),
        readFile: async value => { counts.reads++; return Buffer.from(files.get(value.fsPath)); },
      },
      openTextDocument: async value => ({ uri: value, lineCount: 10 }),
      onDidChangeTextDocument: change.subscribe,
      onDidChangeWorkspaceFolders: event().subscribe,
      onDidChangeConfiguration: event().subscribe,
      createFileSystemWatcher: () => {
        counts.watchers++;
        return {
          dispose: () => counts.watcherDisposed++,
          onDidCreate: event().subscribe, onDidChange: diskChange.subscribe, onDidDelete: event().subscribe,
        };
      },
    },
    env: { clipboard: { writeText: async text => { opened = { copied: text }; } } },
    window: {
      showWarningMessage: text => messages.push(text),
      showInformationMessage: text => messages.push(text),
      showErrorMessage: text => messages.push(text),
      showTextDocument: async (document, options) => { opened = { document, options }; return { revealRange() {} }; },
      createQuickPick: () => {
        const events = Object.fromEntries(['change', 'accept', 'button', 'itemButton', 'hide'].map(name => [name, event()]));
        picker = {
          events, items: [], selectedItems: [], disposed: false,
          onDidChangeValue: events.change.subscribe, onDidAccept: events.accept.subscribe,
          onDidTriggerButton: events.button.subscribe, onDidTriggerItemButton: events.itemButton.subscribe,
          onDidHide: events.hide.subscribe,
          show() {}, hide() { events.hide.fire(); }, dispose() { this.disposed = true; },
        };
        return picker;
      },
    },
  };
  const context = { subscriptions: [] };
  loadSource('src/routeSearchCommand.ts', vscode).registerRouteSearch(context);
  return { vscode, context, files, counts, messages, excludes, commands, change, diskChange, picker: () => picker, opened: () => opened };
}

test('route search registers lazily, respects trust and disposes its watcher on close', async () => {
  const env = setup();
  const search = env.commands.get('starttool.searchRoutes');
  assert.equal(env.counts.lists, 0);
  assert.equal(env.counts.watchers, 0);
  env.vscode.workspace.isTrusted = false;
  await search();
  assert.equal(env.messages.length, 1);
  assert.equal(env.counts.reads, 0);
  env.vscode.workspace.isTrusted = true;
  await search('GET http://localhost:8080/api/users/42?x=1');
  const picker = env.picker();
  assert.equal(picker.items[0].label, 'GET /api/users/:id');
  assert.equal(picker.items[0].alwaysShow, true);
  assert.equal(picker.busy, false);
  assert(env.excludes[0].includes('**/ignored/**'));
  assert(!env.excludes[0].includes('**/keep/**'));
  picker.hide();
  assert.equal(picker.disposed, true);
  assert.equal(env.counts.watcherDisposed, 1);
  await search('/api/users/42');
  assert.equal(env.counts.reads, 1, 'unchanged files should reuse their cached analysis');
  env.picker().hide();
});

test('route search uses unsaved documents, copies the composed route and navigates to its line', async () => {
  const env = setup();
  const search = env.commands.get('starttool.searchRoutes');
  const uri = env.vscode.Uri.file('/project/users.ts');
  env.vscode.workspace.textDocuments = [{
    uri, fileName: uri.fsPath, version: 1, isClosed: false,
    getText: () => "// changed in editor\napp.get('/unsaved/:id', getUser);",
  }];
  await search('GET /unsaved/42');
  const picker = env.picker();
  assert.equal(env.counts.reads, 0);
  assert.equal(picker.items[0].route.line, 1);
  picker.events.itemButton.fire({ item: picker.items[0] });
  assert.equal(env.opened().copied, 'GET /unsaved/:id');
  picker.selectedItems = [picker.items[0]];
  picker.events.accept.fire();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(env.opened().document.uri.fsPath, uri.fsPath);
  assert.equal(env.opened().options.selection.start.line, 1);
  assert.equal(picker.disposed, true);
});

test('route search flags routes whose constants cannot be resolved in the workspace', async () => {
  const env = setup();
  env.files.set('/project/SaleController.java', `public class SaleController {
  @RequestMapping(value = Constants.ServiceMappingPath.SALE + "/queryPlanCode", method = RequestMethod.POST)
  public void queryPlanCode() {}
}`);
  await env.commands.get('starttool.searchRoutes')('queryPlanCode');
  const picker = env.picker();
  assert.equal(picker.items[0].label, '$(warning) POST /{SALE}/queryPlanCode');
  assert.match(picker.items[0].description, /常量未解析/);
  assert.match(picker.items[0].detail, /未解析常量: Constants\.ServiceMappingPath\.SALE/);
  assert.match(picker.title, /含未解析常量/);
  picker.hide();
});

test('route search shows empty matches and never navigates from a placeholder', async () => {
  const env = setup();
  await env.commands.get('starttool.searchRoutes')('nonexistent');
  const picker = env.picker();
  assert.equal(picker.items[0].label, '没有匹配的路由');
  picker.selectedItems = [picker.items[0]];
  picker.events.accept.fire();
  assert.equal(env.opened(), undefined);
  picker.hide();
});

test('watcher invalidation refreshes equal-size files despite an unchanged timestamp', async () => {
  const env = setup();
  const search = env.commands.get('starttool.searchRoutes');
  await search('');
  const picker = env.picker();
  env.files.set('/project/users.ts', "app.get('/new/users/:id', getUser);");
  assert.equal(env.files.get('/project/users.ts').length, "app.get('/api/users/:id', getUser);".length);
  env.diskChange.fire(env.vscode.Uri.file('/project/users.ts'));
  assert.equal(picker.busy, true);
  picker.selectedItems = [picker.items[0]];
  picker.events.accept.fire();
  assert.equal(env.opened(), undefined, 'stale results cannot be accepted while refreshing');
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.equal(picker.items[0].label, 'GET /new/users/:id');
  assert.equal(env.counts.reads, 2);
  picker.hide();
});

test('excluded builds and unrelated documents cannot trigger workspace indexing', async () => {
  const env = setup();
  await env.commands.get('starttool.searchRoutes')('');
  env.diskChange.fire(env.vscode.Uri.file('/project/target/generated.ts'));
  env.change.fire({ document: { uri: env.vscode.Uri.file('/outside/other.ts'), fileName: '/outside/other.ts' }, contentChanges: [{}] });
  env.change.fire({ document: { uri: env.vscode.Uri.file('/project/users.ts'), fileName: '/project/users.ts' }, contentChanges: [] });
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.equal(env.counts.lists, 1);
  env.diskChange.fire(env.vscode.Uri.file('/project/users.ts'));
  env.picker().hide();
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.equal(env.counts.lists, 1, 'closing cancels a pending refresh');
});

test('route shortcut leaves native string search bindings intact', () => {
  const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  const binding = pkg.contributes.keybindings.find(item => item.command === 'starttool.searchRoutes');
  assert.equal(binding.mac, 'cmd+alt+shift+f');
  assert.equal(binding.key, 'ctrl+alt+shift+f');
  assert(!pkg.contributes.keybindings.some(item => item.mac === 'cmd+shift+f' || item.key === 'ctrl+shift+f'));
  assert(!pkg.contributes.keybindings.some(item => item.mac === 'cmd+shift+l' || item.key === 'ctrl+shift+l'));
});
