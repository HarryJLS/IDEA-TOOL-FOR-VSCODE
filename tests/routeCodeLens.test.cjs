const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadSource } = require('./helpers.cjs');

function makeEvent() {
  const listeners = new Set();
  return {
    subscribe: (fn) => {
      listeners.add(fn);
      return { dispose: () => listeners.delete(fn) };
    },
    fire: (data) => {
      for (const fn of [...listeners]) fn(data);
    },
  };
}

function setupEnv(filesMap, cfgOverrides = {}) {
  const files = new Map(filesMap);
  const commands = new Map();
  let codeLensProvider;
  let copiedText;
  let statusMsg;
  let quickPickChoices;
  let listCount = 0;

  const docChange = makeEvent();
  const cfgChange = makeEvent();
  const uri = (file) => ({ scheme: 'file', fsPath: file, toString: () => `file://${file}` });

  const vscode = {
    Uri: { file: uri },
    RelativePattern: class {
      constructor(base, pattern) {
        this.base = base;
        this.pattern = pattern;
      }
    },
    Range: class {
      constructor(sl, sc, el, ec) {
        this.start = { line: sl, character: sc };
        this.end = { line: el, character: ec };
      }
    },
    CodeLens: class {
      constructor(range, command) {
        this.range = range;
        this.command = command;
      }
    },
    EventEmitter: class {
      constructor() {
        this._ev = makeEvent();
        this.event = this._ev.subscribe;
      }
      fire(v) {
        this._ev.fire(v);
      }
      dispose() {}
    },
    CancellationTokenSource: class {
      token = { isCancellationRequested: false };
      cancel() {
        this.token.isCancellationRequested = true;
      }
      dispose() {}
    },
    commands: {
      registerCommand: (id, fn) => {
        commands.set(id, fn);
        return { dispose: () => commands.delete(id) };
      },
    },
    languages: {
      registerCodeLensProvider: (_selector, provider) => {
        codeLensProvider = provider;
        return { dispose: () => {} };
      },
    },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: uri('/project') }],
      getWorkspaceFolder: (u) => (u.fsPath.startsWith('/project/') ? { uri: uri('/project') } : undefined),
      textDocuments: [],
      getConfiguration: (section) => ({
        get: (key, fallback) => {
          const full = `${section}.${key}`;
          return full in cfgOverrides ? cfgOverrides[full] : fallback;
        },
      }),
      findFiles: async () => {
        listCount++;
        return [...files.keys()].map(uri);
      },
      fs: {
        stat: async (u) => ({ mtime: 1, size: files.get(u.fsPath).length }),
        readFile: async (u) => Buffer.from(files.get(u.fsPath)),
      },
      createFileSystemWatcher: () => ({
        dispose: () => {},
        onDidCreate: makeEvent().subscribe,
        onDidChange: makeEvent().subscribe,
        onDidDelete: makeEvent().subscribe,
      }),
      onDidChangeTextDocument: docChange.subscribe,
      onDidCloseTextDocument: makeEvent().subscribe,
      onDidChangeWorkspaceFolders: makeEvent().subscribe,
      onDidChangeConfiguration: cfgChange.subscribe,
      onDidGrantWorkspaceTrust: makeEvent().subscribe,
    },
    env: {
      clipboard: {
        writeText: async (text) => {
          copiedText = text;
        },
      },
    },
    window: {
      setStatusBarMessage: (msg) => {
        statusMsg = msg;
      },
      showErrorMessage: () => {},
      showQuickPick: async (items) => {
        quickPickChoices = items;
        return items[1];
      },
    },
  };

  const mod = loadSource('src/routeCodeLens.ts', vscode);
  const context = { subscriptions: [] };
  mod.registerRouteCodeLens(context);
  return {
    mod,
    vscode,
    commands,
    provider: () => codeLensProvider,
    copied: () => copiedText,
    status: () => statusMsg,
    quickPick: () => quickPickChoices,
    listCount: () => listCount,
    makeDoc: (filePath, text, version = 1) => ({
      uri: uri(filePath),
      fileName: filePath,
      version,
      isClosed: false,
      lineCount: text.split('\n').length,
      getText: () => text,
    }),
  };
}

test('route CodeLens resolves Java Spring + application.yml context-path and copies full route on click', async () => {
  const controller = `@RestController
@RequestMapping("/api/orders")
public class OrderController {
    @GetMapping("/{id}")
    public String getOrder() { return ""; }
}`;
  const yml = `server:\n  servlet:\n    context-path: /mall\n`;

  const env = setupEnv([
    ['/project/src/OrderController.java', controller],
    ['/project/src/main/resources/application.yml', yml],
  ]);

  const doc = env.makeDoc('/project/src/OrderController.java', controller);
  // First call returns immediate single-file route without blocking
  const initialLenses = env.provider().provideCodeLenses(doc);
  assert.equal(initialLenses.length, 1);
  assert.equal(initialLenses[0].range.start.line, 3);
  assert.equal(initialLenses[0].command.title, '$(copy) GET /api/orders/{id}');

  // Wait for lazy workspace scan to complete and upgrade with context-path from application.yml
  await new Promise((r) => setTimeout(r, 30));
  const fullLenses = env.provider().provideCodeLenses(doc);
  assert.equal(fullLenses.length, 1);
  assert.equal(fullLenses[0].command.title, '$(copy) GET /mall/api/orders/{id}');

  // Clicking the CodeLens copies the full route path
  await env.commands.get('starttool.copyRoute')(...fullLenses[0].command.arguments);
  assert.equal(env.copied(), '/mall/api/orders/{id}');
  assert.match(env.status(), /\/mall\/api\/orders\/\{id\}/);
});

test('route CodeLens flags routes whose constants live outside the workspace', async () => {
  const controller = `public class SaleActivityController {
    @RequestMapping(value = Constants.ServiceMappingPath.SALE_ACTIVITY_CONFIG_SERVICE + "/queryPlanCode", method = RequestMethod.POST)
    public String queryPlanCode() { return ""; }
}`;

  const env = setupEnv([['/project/src/SaleActivityController.java', controller]]);
  const doc = env.makeDoc('/project/src/SaleActivityController.java', controller);
  const lenses = env.provider().provideCodeLenses(doc);
  assert.equal(lenses.length, 1);
  assert.equal(lenses[0].range.start.line, 1);
  assert.equal(
    lenses[0].command.title,
    '$(copy) $(warning) POST /{SALE_ACTIVITY_CONFIG_SERVICE}/queryPlanCode',
  );
  assert.match(lenses[0].command.tooltip, /常量未解析/);

  await env.commands.get('starttool.copyRoute')(...lenses[0].command.arguments);
  assert.equal(env.copied(), '/{SALE_ACTIVITY_CONFIG_SERVICE}/queryPlanCode');
  assert.match(env.status(), /未解析常量/);
});

test('route CodeLens supports Go, Python, Rust, and TypeScript routes and merges same-path methods', async () => {
  const goCode = `package main
func register(r *gin.Engine) {
    v1 := r.Group("/api/v1")
    v1.POST("/users", createUser)
}`;
  const pyCode = `from fastapi import APIRouter
router = APIRouter(prefix="/items")
@router.get("/{item_id}")
def get_item(): pass`;
  const rsCode = `pub fn routes() -> Router {
    Router::new().route("/todos", get(list_todos).post(create_todo))
}`;
  const tsCode = `@Controller('products')
export class ProductController {
  @Delete(':id')
  remove() {}
}`;

  const env = setupEnv(
    [
      ['/project/main.go', goCode],
      ['/project/items.py', pyCode],
      ['/project/routes.rs', rsCode],
      ['/project/product.controller.ts', tsCode],
    ],
    { 'starttool.routeCodeLens.copyFormat': 'path' },
  );

  const goLenses = env.provider().provideCodeLenses(env.makeDoc('/project/main.go', goCode));
  assert.equal(goLenses[0].command.title, '$(copy) POST /api/v1/users');
  await env.commands.get('starttool.copyRoute')(...goLenses[0].command.arguments);
  assert.equal(env.copied(), '/api/v1/users');

  const pyLenses = env.provider().provideCodeLenses(env.makeDoc('/project/items.py', pyCode));
  assert.equal(pyLenses[0].command.title, '$(copy) GET /items/{item_id}');

  // Rust .route("/todos", get(...).post(...)) merges into one single-click copy button in path mode
  const rsLenses = env.provider().provideCodeLenses(env.makeDoc('/project/routes.rs', rsCode));
  assert.equal(rsLenses.length, 1);
  assert.equal(rsLenses[0].command.title, '$(copy) GET/POST /todos');
  await env.commands.get('starttool.copyRoute')(...rsLenses[0].command.arguments);
  assert.equal(env.copied(), '/todos');

  const tsLenses = env.provider().provideCodeLenses(env.makeDoc('/project/product.controller.ts', tsCode));
  assert.equal(tsLenses[0].command.title, '$(copy) DELETE /products/:id');
});

test('route CodeLens supports methodAndPath format, QuickPick for 3+ paths on one line, and skips non-route files without scanning', async () => {
  const plainJava = `package demo;\npublic class User { private String name; }`;
  const env = setupEnv([['/project/User.java', plainJava]], {
    'starttool.routeCodeLens.copyFormat': 'methodAndPath',
  });

  // Non-route file returns [] and NEVER triggers a workspace scan!
  const emptyLenses = env.provider().provideCodeLenses(env.makeDoc('/project/User.java', plainJava));
  assert.equal(emptyLenses.length, 0);
  assert.equal(env.listCount(), 0);

  // 3 distinct paths on the same line collapse into a QuickPick button
  const groups = env.mod.buildRouteLensGroups(
    [
      { method: 'GET', path: '/a', fullPath: '/api/a', file: '/project/A.java', line: 5, framework: 'Spring' },
      { method: 'POST', path: '/b', fullPath: '/api/b', file: '/project/A.java', line: 5, framework: 'Spring' },
      { method: 'DELETE', path: '/c', fullPath: '/api/c', file: '/project/A.java', line: 5, framework: 'Spring' },
    ],
    'methodAndPath',
  );
  assert.equal(groups.length, 1);
  assert.equal(groups[0].title, '$(copy) 复制路由 (3 个)…');
  assert.equal(groups[0].directCopyText, undefined);

  await env.commands.get('starttool.copyRoute')(groups[0]);
  assert.equal(env.quickPick().length, 3);
  assert.equal(env.copied(), 'POST /api/b');
});

test('route CodeLens resolves constants that only exist in a jar dependency', async () => {
  const fixtures = loadSource('test/routeJarFixtures.ts');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'route-lens-'));
  try {
    const className = 'com/zhongan/demo/brain/constants/Constants$ServiceMappingPath';
    const dir = path.join(repo, 'com', 'zhongan', 'demo-share', '1.0.110');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'demo-share-1.0.110.jar'),
      fixtures.buildJar([
        {
          name: `${className}.class`,
          data: fixtures.buildClassFile(className, [
            ['SALE_ACTIVITY_CONFIG_SERVICE', '/api/v1/saleActivityConfigService'],
          ]),
          deflate: true,
        },
      ]),
    );

    const controller = `package com.zhongan.demo.controller;
import com.zhongan.demo.brain.constants.Constants;
public class SaleActivityController {
    @RequestMapping(value = Constants.ServiceMappingPath.SALE_ACTIVITY_CONFIG_SERVICE + "/queryCampaignById", method = RequestMethod.GET)
    public String queryCampaignById() { return ""; }
}`;
    const env = setupEnv(
      [['/project/src/SaleActivityController.java', controller]],
      { 'starttool.routeSearch.jarConstants.repositories': [repo] },
    );
    const doc = env.makeDoc('/project/src/SaleActivityController.java', controller);

    // 首次渲染同步返回占位符，jar 常量随后异步补齐
    const initial = env.provider().provideCodeLenses(doc);
    assert.equal(initial.length, 1);

    let lenses = initial;
    for (let i = 0; i < 100 && !lenses[0].command.title.includes('saleActivityConfigService'); i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      lenses = env.provider().provideCodeLenses(doc);
    }
    assert.equal(lenses[0].command.title, '$(copy) GET /api/v1/saleActivityConfigService/queryCampaignById');

    await env.commands.get('starttool.copyRoute')(...lenses[0].command.arguments);
    assert.equal(env.copied(), '/api/v1/saleActivityConfigService/queryCampaignById');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
