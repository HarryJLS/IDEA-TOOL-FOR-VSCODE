const vscode = require("vscode");
const fs = require("node:fs/promises");
const path = require("node:path");
const assert = require("node:assert/strict");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn, message, timeout = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await fn()) return;
    await delay(100);
  }
  throw new Error(message);
}
exports.run = async function () {
  const root = vscode.workspace.workspaceFolders[0].uri.fsPath;
  const extension = vscode.extensions.getExtension(
    "Moxiao.idea-tool-for-vscode",
  );
  assert(extension);
  await extension.activate();
  const { loadSource } = require(path.join(__dirname, "../tests/helpers.cjs"));
  const { scanToolchains } = loadSource("src/toolchains.ts");
  const { RefSymbolKind } = loadSource("src/copyReference.ts");
  for (const [name, value] of Object.entries(RefSymbolKind)) {
    assert.equal(
      value,
      vscode.SymbolKind[name],
      `RefSymbolKind.${name} must match vscode.SymbolKind`,
    );
  }
  const installed = await scanToolchains();
  const nodeRuntime = installed.find(item => item.kind === "node" && !item.error);
  assert(nodeRuntime, "system scan must find an installed Node runtime");
  const commands = await vscode.commands.getCommands(true);
  assert(commands.includes("starttool.open"));
  assert(commands.includes("starttool.copyReference"));
  assert(commands.includes("starttool.searchRoutes"));
  assert(commands.includes("starttool.runEntry"));
  assert(commands.includes("starttool.configAction"));
  assert(commands.includes("gitJetLog.open"));
  assert(commands.includes("gitJetLog.openCommit"));
  assert(commands.includes("gitJetLog.toggleBlame"));
  assert(commands.includes("gitJetLog.diffPrevFile"));
  assert(commands.includes("gitJetLog.diffNextFile"));
  await fs.access(path.join(root, ".idea/runConfigurations"));
  const doc = await vscode.workspace.openTextDocument(
    path.join(root, "server.js"),
  );
  await vscode.window.showTextDocument(doc);
  const lenses = await vscode.commands.executeCommand(
    "vscode.executeCodeLensProvider",
    doc.uri,
  );
  assert(
    lenses.some((l) => l.command?.command === "starttool.runEntry"),
    "entry CodeLens must be registered",
  );
  assert(lenses.some((l) => l.command?.command === "starttool.editEntry"), "entry must expose an edit configuration action");
  await fs.writeFile(path.join(root, ".env"), "TOKEN=from-file\nFILE_ONLY=loaded\n");
  const config = {
    id: "",
    root,
    kind: "node",
    name: "Smoke Web",
    cwd: ".",
    entry: "server.js",
    args: '"hello world"',
    vmArgs: "--stack-trace-limit=42",
    toolchainPath: nodeRuntime.path,
    envFiles: [".env"],
    env: { TOKEN: "from-config" },
  };
  await vscode.commands.executeCommand(
    "starttool.runEntry",
    { file: doc.uri.fsPath, line: 3, config },
    false,
  );
  await until(async () => {
    try {
      return (
        JSON.parse(
          await fs.readFile(path.join(root, "run-result.json"), "utf8"),
        ).token === "from-config"
      );
    } catch {
      return false;
    }
  }, "native task did not run");
  const result = JSON.parse(
    await fs.readFile(path.join(root, "run-result.json"), "utf8"),
  );
  assert.deepEqual(result.args, ["hello world"]);
  assert.equal(await fs.realpath(result.execPath), await fs.realpath(nodeRuntime.path));
  assert.equal(result.fileOnly, "loaded");
  assert(result.vmArgs.includes("--stack-trace-limit=42"));
  await until(
    () =>
      vscode.tasks.taskExecutions.every(
        (e) => e.task.source !== "IDEA Start Tool",
      ),
    "task did not exit",
  );
  const files = await fs.readdir(path.join(root, ".idea/runConfigurations"));
  assert.equal(files.length, 1);
  // Re-enter with defaults: existing arguments and environment must survive.
  await vscode.commands.executeCommand(
    "starttool.runEntry",
    { file: doc.uri.fsPath, line: 3, config: { ...config, args: "", env: {} } },
    false,
  );
  await until(
    () =>
      vscode.tasks.taskExecutions.every(
        (e) => e.task.source !== "IDEA Start Tool",
      ),
    "second task did not exit",
  );
  assert.equal(
    (await fs.readdir(path.join(root, ".idea/runConfigurations"))).length,
    1,
  );
  assert.match(
    await fs.readFile(
      path.join(root, ".idea/runConfigurations", files[0]),
      "utf8",
    ),
    /from-config/,
  );
  // Current-file mode must resolve fresh source and preserve saved launch settings.
  await fs.rm(path.join(root, "run-result.json"));
  await vscode.commands.executeCommand("starttool.configAction", "__file", "run");
  await until(async () => {
    try { return JSON.parse(await fs.readFile(path.join(root, "run-result.json"), "utf8")).token === "from-config"; }
    catch { return false; }
  }, "current-file toolbar action did not reuse configured environment");
  await until(() => vscode.tasks.taskExecutions.every((e) => e.task.source !== "IDEA Start Tool"), "current-file task did not exit");
  await vscode.commands.executeCommand("starttool.runWidget.focus");
  let stopped = false;
  const tracker = vscode.debug.registerDebugAdapterTrackerFactory("*", {
    createDebugAdapterTracker: () => ({
      onDidSendMessage: (m) => {
        if (m.type === "event" && m.event === "stopped") stopped = true;
      },
    }),
  });
  const breakpoint = new vscode.SourceBreakpoint(
    new vscode.Location(doc.uri, new vscode.Position(3, 0)),
  );
  vscode.debug.addBreakpoints([breakpoint]);
  await vscode.commands.executeCommand(
    "starttool.runEntry",
    { file: doc.uri.fsPath, line: 3, config },
    true,
  );
  await until(() => stopped, "debugger failed to hit breakpoint", 30000);
  const session = vscode.debug.activeDebugSession;
  assert(session);
  const evaluation = await session.customRequest("evaluate", {
    expression: "process.env.TOKEN",
    context: "repl",
  });
  assert.match(evaluation.result, /from-config/);
  const threads = await session.customRequest("threads");
  assert(threads.threads.length);
  const stack = await session.customRequest("stackTrace", {
    threadId: threads.threads[0].id,
  });
  assert(stack.stackFrames.length);
  const scopes = await session.customRequest("scopes", {
    frameId: stack.stackFrames[0].id,
  });
  assert(scopes.scopes.length);
  const vars = await session.customRequest("variables", {
    variablesReference: scopes.scopes[0].variablesReference,
  });
  assert(Array.isArray(vars.variables));
  await vscode.commands.executeCommand("starttool.debugPanel.focus");
  await vscode.commands.executeCommand("starttool.debugRefresh");
  await vscode.commands.executeCommand("starttool.stop");
  await until(
    () => !vscode.debug.activeDebugSession,
    "debug session did not stop",
  );
  vscode.debug.removeBreakpoints([breakpoint]);
  tracker.dispose();
  // Stop must end the actual process and release its listening port.
  await fs.writeFile(path.join(root, "long.js"), `const fs = require('node:fs');
const path = require('node:path');
const server = require('node:net').createServer();
server.listen(0, '127.0.0.1', () => fs.writeFileSync(path.join(__dirname, 'long-result.json'), JSON.stringify({pid:process.pid, port:server.address().port})));
setInterval(() => {}, 1000);
`);
  await vscode.commands.executeCommand("starttool.runEntry", { file: path.join(root, "long.js"), line: 3, config: { ...config, name: "Long running server", entry: "long.js", allowParallel: true } }, false);
  await until(async () => { try { await fs.access(path.join(root, "long-result.json")); return true; } catch { return false; } }, "long running server did not start");
  const live = JSON.parse(await fs.readFile(path.join(root, "long-result.json"), "utf8"));
  process.kill(live.pid, 0);
  await vscode.commands.executeCommand("starttool.stop");
  await until(() => { try { process.kill(live.pid, 0); return false; } catch (error) { return error.code === "ESRCH"; } }, "stop did not terminate the service process");
  await until(() => vscode.tasks.taskExecutions.every((e) => e.task.source !== "IDEA Start Tool"), "stopped task stayed active");
  const probe = require("node:net").createServer();
  await new Promise((resolve, reject) => { probe.once("error", reject); probe.listen(live.port, "127.0.0.1", resolve); });
  await new Promise((resolve) => probe.close(resolve));
  // Copy Reference must work even without a Java language server: the text
  // fallback resolves the enclosing class/method and writes the IDEA-style
  // qualified reference to the clipboard.
  const javaSource = `package com.zhongan.castle.zeus.ops.api.controller;

public class ZenithRuleController {
    public void bindChatId() {
        // cursor
    }
}`;
  const javaPath = path.join(root, "ZenithRuleController.java");
  await fs.writeFile(javaPath, javaSource);
  const javaDoc = await vscode.workspace.openTextDocument(javaPath);
  const javaEditor = await vscode.window.showTextDocument(javaDoc);
  const cursor = javaDoc.positionAt(javaSource.indexOf("// cursor"));
  javaEditor.selection = new vscode.Selection(cursor, cursor);
  await vscode.commands.executeCommand("starttool.copyReference");
  assert.equal(
    await vscode.env.clipboard.readText(),
    "com.zhongan.castle.zeus.ops.api.controller.ZenithRuleController#bindChatId",
  );
  // Search a composed route using a concrete URL, then accept the first result
  // through the native QuickPick and check its exact annotation location.
  const routePath = path.join(root, "RouteController.java");
  await fs.writeFile(routePath, `@RestController
@RequestMapping("/api/users")
public class RouteController {
  @GetMapping("/{id}")
  public void getUser() {}
}`);
  const selectRoute = async (query, expectedLabel) => {
    let routePicker;
    let hidden = false;
    const acceptEvents = [];
    const pickerEvents = [];
    const createQuickPick = vscode.window.createQuickPick;
    vscode.window.createQuickPick = function (...args) {
      routePicker = createQuickPick.apply(this, args);
      pickerEvents.push(
        routePicker.onDidAccept(() => acceptEvents.push({
          busy: routePicker.busy,
          selected: routePicker.selectedItems.map(item => item.label),
          active: routePicker.activeItems.map(item => item.label),
        })),
        routePicker.onDidHide(() => { hidden = true; }),
      );
      return routePicker;
    };
    try {
      await vscode.commands.executeCommand("starttool.searchRoutes", query);
      await until(() => routePicker && !routePicker.busy, "route search did not finish indexing");
      assert.equal(routePicker.items[0].label, expectedLabel, JSON.stringify(routePicker.items));
      // QuickPick updates cross the extension-host IPC boundary. Retry the
      // native action while it is ready until the UI acknowledges acceptance.
      try {
        await until(async () => {
          if (vscode.window.activeTextEditor?.document.uri.fsPath === routePath
            && vscode.window.activeTextEditor.selection.active.line === 3) return true;
          if (!hidden && !routePicker.busy) {
            await vscode.commands.executeCommand("workbench.action.acceptSelectedQuickOpenItem");
          }
          return false;
        }, "route search did not open the declaration");
      } catch (error) {
        throw new Error(`${error.message}: ${JSON.stringify({ hidden, acceptEvents,
          activeEditor: vscode.window.activeTextEditor?.document.uri.fsPath,
          line: vscode.window.activeTextEditor?.selection.active.line })}`);
      }
    } finally {
      vscode.window.createQuickPick = createQuickPick;
      for (const subscription of pickerEvents) subscription.dispose();
    }
  };
  await selectRoute("GET http://localhost:8080/api/users/42?name=test", "GET /api/users/{id}");
  assert.equal(vscode.window.activeTextEditor.selection.active.line, 3);
  const routeEditor = vscode.window.activeTextEditor;
  await routeEditor.edit(edit => edit.replace(new vscode.Range(1, 0, 1, routeEditor.document.lineAt(1).text.length), '@RequestMapping("/changed/users")'));
  routeEditor.selection = new vscode.Selection(0, 0, 0, 0);
  await selectRoute("GET /changed/users/42", "GET /changed/users/{id}");
  await vscode.commands.executeCommand("workbench.action.closeQuickOpen");
  await vscode.commands.executeCommand("starttool.open");
  // The activity bar icon is the main entry to Git Log, which opens in the bottom
  // panel tab by default. Making the entry view visible is what a click on that
  // icon does: it must load the Git Log panel tab. The smoke test shares the
  // extension host process with the extension, so record the git child processes
  // it starts.
  const childProcess = require("node:child_process");
  const realSpawn = childProcess.spawn;
  const repoRoot = await fs.realpath(root);
  const gitLogReads = [];
  childProcess.spawn = function (command, args, options) {
    if (command === "git" && options && options.cwd === repoRoot && args.includes("log")) {
      gitLogReads.push(args);
    }
    return realSpawn.apply(this, arguments);
  };
  try {
    await vscode.commands.executeCommand("gitJetLog.home.focus");
    await until(
      () => gitLogReads.length > 0,
      "the activity bar icon did not load the Git Log panel tab",
    );
  } finally {
    childProcess.spawn = realSpawn;
  }
  // Render the packaged Monaco page in a real VS Code Webview. Its rendered
  // acknowledgement arrives only after the local Worker computed the changes.
  const { IdeaDiffPanel } = loadSource('src/panel/ideaDiffPanel.ts', vscode);
  const { GitCliService } = loadSource('src/git/gitService.ts', vscode);
  const diffFile = path.join(root, 'compare.py');
  const oldText = 'def greeting(name):\n    return "Hello " + name\n\ndef keep():\n    return True\n';
  await fs.writeFile(diffFile, oldText);
  const gitExec = args => childProcess.execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, encoding: 'utf8' });
  gitExec(['add', '--', 'compare.py']);
  gitExec(['-c', 'user.name=smoke', '-c', 'user.email=smoke@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'diff fixture']);
  const diffSha = gitExec(['rev-parse', 'HEAD']).trim();
  await fs.writeFile(diffFile, oldText.replace('"Hello "', '"Welcome "') + '\ndef added():\n    return 42\n');
  const leftUri = vscode.Uri.from({ scheme: 'git-jetlog', path: '/compare.py', query: `sha=${diffSha}` });
  const rightUri = vscode.Uri.file(diffFile);
  const diffMessages = [];
  let diffPanel;
  const createPanel = vscode.window.createWebviewPanel;
  const diffOutput = vscode.window.createOutputChannel('IDEA Diff Smoke');
  const diffService = new IdeaDiffPanel(extension.extensionUri,
    { bindCustomHost() {}, openAdjacentCustomDiff: async () => false }, diffOutput);
  vscode.window.createWebviewPanel = function (...args) {
    const panel = createPanel.apply(this, args);
    if (args[0] === IdeaDiffPanel.viewType) {
      diffPanel = panel;
      panel.webview.onDidReceiveMessage(message => diffMessages.push(message));
    }
    return panel;
  };
  try {
    const info = { leftUri, rightUri, filePath: 'compare.py', index: 0, total: 1 };
    await diffService.open({ info,
      source: 'commit', git: new GitCliService(root), title: 'compare.py (IDEA Diff smoke)', token: 0 });
    await until(() => diffMessages.some(message => message.type === 'rendered'),
      `IDEA Diff did not render: ${JSON.stringify(diffMessages)}`, 15000);
    assert.equal(diffMessages.find(message => message.type === 'rendered').changes, 2);
    assert.equal(diffMessages.find(message => message.type === 'rendered').selected, 0);
    assert.ok(!diffMessages.some(message => message.type === 'error'), JSON.stringify(diffMessages));
    assert.ok(vscode.window.tabGroups.activeTabGroup.activeTab.input instanceof vscode.TabInputWebview);
    await diffPanel.webview.postMessage({ type: 'navigate', id: 0, delta: 1 });
    await until(() => diffMessages.some(message => message.type === 'position' && message.selected === 1),
      'next change did not select the EOF insertion');
    // Repeated next at the EOF anchor must cross the file boundary rather than
    // selecting that same insertion again after Monaco clamps its left cursor.
    await diffPanel.webview.postMessage({ type: 'navigate', id: 0, delta: 1 });
    await until(() => diffMessages.some(message => message.type === 'adjacent'),
      'EOF insertion navigation repeated the current change');
    const rendered = diffMessages.filter(message => message.type === 'rendered').length;
    await vscode.window.showTextDocument(rightUri);
    diffPanel.reveal();
    await until(() => diffMessages.filter(message => message.type === 'rendered').length > rendered,
      'IDEA Diff did not restore after its Webview context was released');
    assert.equal(diffMessages.filter(message => message.type === 'rendered').at(-1).selected, 1);
    const refreshed = diffMessages.filter(message => message.type === 'rendered').length;
    const edit = new vscode.WorkspaceEdit();
    edit.insert(rightUri, new vscode.Position(1, 0), '# unsaved edit\n');
    assert.equal(await vscode.workspace.applyEdit(edit), true);
    await until(() => diffMessages.filter(message => message.type === 'rendered').length > refreshed,
      'IDEA Diff did not refresh after unsaved edits');
    assert.equal(diffMessages.filter(message => message.type === 'rendered').at(-1).selected, 1);
    // An obsolete command must not move the refreshed page.
    const positions = diffMessages.filter(message => message.type === 'position').length;
    await diffPanel.webview.postMessage({ type: 'reveal', id: -1, edge: 'first' });
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(diffMessages.filter(message => message.type === 'position').length, positions);
    console.log('STARTTOOL_IDEA_DIFF_PASSED: packaged Monaco, local Worker, EOF navigation, unsaved refresh, stale-message rejection and hidden-context restoration');
  } finally {
    vscode.window.createWebviewPanel = createPanel;
    diffService.dispose(); diffOutput.dispose();
  }
  console.log(
    "STARTTOOL_HOST_TEST_PASSED: CodeLens run/edit actions, current-file toolbar, native terminal tasks, deduplication, native Node debugger, breakpoint, stack, scopes, variables, panels, process termination, port release, Copy Reference, route search with unsaved edits and the Git Log panel tab",
  );
};
