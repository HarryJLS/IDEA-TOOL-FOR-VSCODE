import * as vscode from "vscode";
import fs from "node:fs/promises";
import path from "node:path";
import { ConfigStore } from "./store";
import { discoverFile, DiscoveryContext } from "./discovery";
import { Entry, identity, isPathWithin, PackageManager, RunConfig } from "./model";
import { Launcher } from "./launcher";
import { ConfigPanel } from "./configPanel";
import { DebugTree } from "./debugger";
import { DebugPanel } from "./debugPanel";
import { RunWidget } from "./runWidget";
import { BuildProject, isWithinDir, shouldSkipBuildPath } from "./buildModel";
import { BuildRunner } from "./buildRunner";
import { BuildView } from "./buildView";
import { copyReferenceAt } from "./copyReferenceCommand";

const SOURCE_GLOB = "**/*.{rs,java,py,go,ts,tsx,mts,cts,js,jsx,cjs,mjs}";
const PACKAGE_JSON_GLOB = "**/package.json";
const EXCLUDE_GLOB =
  "**/{node_modules,target,.git,.idea,dist,build,out,.next,.nuxt,.venv,venv,.virtualenv,vendor,__pycache__,.gradle,.pytest_cache,coverage,.turbo,.cache,Pods}/**";

const SKIP_SOURCE_FILE_RE = /(?:\.d\.[cm]?ts|\.min\.[cm]?js|\.(?:test|spec)\.[cm]?[jt]sx?)$/i;

/** Per-workspace lightweight cache for Cargo.toml, package.json, and lockfiles. */
class DiscoveryCache {
  private pmByDir = new Map<string, PackageManager>();
  private pkgByDir = new Map<string, DiscoveryContext>();
  private cargoByDir = new Map<string, { manifest?: string; manifestFile?: string }>();

  clear(): void {
    this.pmByDir.clear();
    this.pkgByDir.clear();
    this.cargoByDir.clear();
  }

  async detectPackageManager(dir: string, root: string): Promise<PackageManager> {
    const visited: string[] = [];
    let cur = dir;
    let resolved: PackageManager | undefined;
    const checks: Array<[string, PackageManager]> = [
      ["pnpm-lock.yaml", "pnpm"],
      ["yarn.lock", "yarn"],
      ["bun.lockb", "bun"],
      ["bun.lock", "bun"],
      ["package-lock.json", "npm"],
    ];
    while (cur === root || isPathWithin(cur, root)) {
      const cached = this.pmByDir.get(cur);
      if (cached) {
        resolved = cached;
        break;
      }
      visited.push(cur);
      for (const [lockfile, pm] of checks) {
        try {
          await fs.access(path.join(cur, lockfile));
          resolved = pm;
          break;
        } catch {
          /* try next */
        }
      }
      if (resolved || cur === root) break;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    const finalPm = resolved || "npm";
    for (const d of visited) this.pmByDir.set(d, finalPm);
    return finalPm;
  }

  async findNearestPackageJson(file: string, root: string): Promise<DiscoveryContext> {
    const startDir = path.dirname(file);
    const visited: string[] = [];
    let dir = startDir;
    let found: DiscoveryContext | undefined;
    while (dir === root || isPathWithin(dir, root)) {
      const cached = this.pkgByDir.get(dir);
      if (cached) {
        found = cached;
        break;
      }
      visited.push(dir);
      const pkgFile = path.join(dir, "package.json");
      try {
        const text = await fs.readFile(pkgFile, "utf8");
        const packageJson = JSON.parse(text);
        const packageManager = await this.detectPackageManager(dir, root);
        found = { packageJson, packageJsonFile: pkgFile, packageManager };
        break;
      } catch {
        /* continue upwards */
      }
      if (dir === root) break;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    const result = found || {};
    for (const d of visited) this.pkgByDir.set(d, result);
    return result;
  }

  async findNearestCargoToml(
    file: string,
    root: string,
  ): Promise<{ manifest?: string; manifestFile?: string }> {
    const startDir = path.dirname(file);
    const visited: string[] = [];
    let dir = startDir;
    let found: { manifest?: string; manifestFile?: string } | undefined;
    while (dir === root || isPathWithin(dir, root)) {
      const cached = this.cargoByDir.get(dir);
      if (cached) {
        found = cached;
        break;
      }
      visited.push(dir);
      const manifestFile = path.join(dir, "Cargo.toml");
      try {
        const manifest = await fs.readFile(manifestFile, "utf8");
        found = { manifest, manifestFile };
        break;
      } catch {
        /* continue upwards */
      }
      if (dir === root) break;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    const result = found || {};
    for (const d of visited) this.cargoByDir.set(d, result);
    return result;
  }
}

/** Only watch XML files that actually store JetBrains run configurations. */
function isRelevantIdeaXml(filePath: string): boolean {
  const norm = filePath.replaceAll("\\", "/");
  if (norm.endsWith("/.idea/workspace.xml")) return true;
  if (/\/\.idea\/runConfigurations\/[^/]+\.xml$/i.test(norm)) return true;
  if (/\/\.run\/[^/]+\.xml$/i.test(norm)) return true;
  return false;
}

function entriesSignature(list: Entry[]): string {
  if (!list.length) return "";
  return list
    .map((e) => `${e.line}:${e.config.id}:${e.config.name}`)
    .join("|");
}

function buildCodeLenses(fresh: Entry[]): vscode.CodeLens[] {
  return fresh.flatMap((e) => [
    new vscode.CodeLens(new vscode.Range(e.line, 0, e.line, 0), {
      title: `▶ 运行 ${e.config.name}`,
      command: "starttool.runEntry",
      arguments: [e, false],
    }),
    new vscode.CodeLens(new vscode.Range(e.line, 0, e.line, 0), {
      title: "调试",
      command: "starttool.runEntry",
      arguments: [e, true],
    }),
    new vscode.CodeLens(new vscode.Range(e.line, 0, e.line, 0), {
      title: "编辑配置…",
      command: "starttool.editEntry",
      arguments: [e],
    }),
  ]);
}

export async function activateStarttool(
  context: vscode.ExtensionContext,
): Promise<void> {
  // Copy Reference is a read-only editor action. Register it before the
  // workspace-root check so it also works for standalone files.
  context.subscriptions.push(
    vscode.commands.registerCommand("starttool.copyReference", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        void vscode.window.showWarningMessage("请先在编辑器中打开代码文件");
        return;
      }
      try {
        await copyReferenceAt(editor);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`IDEA Tool: ${message}`);
      }
    }),
  );

  if (!vscode.workspace.isTrusted) {
    let initialized = false;
    context.subscriptions.push(
      vscode.workspace.onDidGrantWorkspaceTrust(() => {
        if (initialized) return;
        initialized = true;
        void initializeExtension(context);
      }),
    );
    return;
  }
  await initializeExtension(context);
}

async function initializeExtension(
  context: vscode.ExtensionContext,
): Promise<void> {
  const roots =
    vscode.workspace.workspaceFolders?.map((f) => f.uri.fsPath) || [];
  if (!roots.length) return;

  // Store selected config in VS Code workspaceState so .idea/ stays 100% clean for JetBrains IDEs & git.
  const store = new ConfigStore(roots, {
    get: () => context.workspaceState.get<string>("starttool.selected"),
    set: async (id) => {
      await context.workspaceState.update("starttool.selected", id);
    },
  });
  await store.initialize();

  // Bottom Status Bar IDEA Run Widget (visible even when no editor is open)
  const statusBuild = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    101,
  );
  statusBuild.command = "starttool.buildProject";
  statusBuild.text = "$(tools)";
  statusBuild.tooltip = "IDEA: 编译项目 (⌘F9 / Ctrl+F9)";
  statusBuild.show();

  const statusSelect = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    100,
  );
  statusSelect.command = "starttool.select";
  statusSelect.show();

  const statusRun = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    99,
  );
  statusRun.command = "starttool.run";
  statusRun.show();

  const statusDebug = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    98,
  );
  statusDebug.command = "starttool.debug";
  statusDebug.text = "$(debug-alt)";
  statusDebug.tooltip = "IDEA: 调试所选配置";
  statusDebug.show();

  const statusStop = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    97,
  );
  statusStop.command = "starttool.stop";
  statusStop.text = "$(debug-stop)";
  statusStop.tooltip = "IDEA: 停止 / 终止进程";
  statusStop.show();
  statusStop.color = new vscode.ThemeColor("errorForeground");

  const lensesChanged = new vscode.EventEmitter<void>();
  const discoveryCache = new DiscoveryCache();
  const entriesByFile = new Map<string, Entry[]>();
  const codeLensCache = new Map<string, { version: number; lenses: vscode.CodeLens[] }>();

  let panel: ConfigPanel;
  let launcher: Launcher;
  let widget: RunWidget;
  let currentFile = context.workspaceState.get(
    "starttool.currentFile",
    !store.current(),
  );
  let sourceEditor = vscode.window.activeTextEditor;
  const rememberEditor = () => {
    const editor = vscode.window.activeTextEditor;
    if (editor?.document.uri.scheme === "file") sourceEditor = editor;
  };

  let lastHasFileEntry: boolean | undefined;
  let lastCtxRunning: boolean | undefined;
  let lastCtxHasRunning: boolean | undefined;

  const updateFileEntryContext = () => {
    const activePath = vscode.window.activeTextEditor?.document.uri.fsPath;
    const hasEntry =
      !!activePath && (entriesByFile.get(activePath)?.length ?? 0) > 0;
    if (hasEntry !== lastHasFileEntry) {
      lastHasFileEntry = hasEntry;
      void vscode.commands.executeCommand(
        "setContext",
        "starttool.hasFileEntry",
        hasEntry,
      );
    }
  };

  const toolbarConfig = (): RunConfig | undefined => {
    if (!currentFile) return store.current();
    const activePath = sourceEditor?.document.uri.fsPath;
    const fileEntries = activePath ? entriesByFile.get(activePath) || [] : [];
    if (!fileEntries.length) return undefined;
    const selected = store.current();
    if (
      selected &&
      fileEntries.some(
        (e) =>
          identity(e.config) ===
          identity({ ...selected, configKey: undefined }),
      )
    )
      return selected;
    return store.configs.find((c) =>
      fileEntries.some(
        (e) =>
          identity(e.config) === identity({ ...c, configKey: undefined }),
      ),
    );
  };

  const changed = () => {
    const c = toolbarConfig();
    const isRunning = !!c && launcher?.running(c.id);
    const totalRunning = launcher?.runningCount() || 0;
    const ctxRunning = isRunning && !c?.allowParallel;
    const ctxHasRunning = totalRunning > 0;

    if (ctxRunning !== lastCtxRunning) {
      lastCtxRunning = ctxRunning;
      void vscode.commands.executeCommand(
        "setContext",
        "starttool.running",
        ctxRunning,
      );
    }
    if (ctxHasRunning !== lastCtxHasRunning) {
      lastCtxHasRunning = ctxHasRunning;
      void vscode.commands.executeCommand(
        "setContext",
        "starttool.hasRunning",
        ctxHasRunning,
      );
    }

    statusSelect.text = currentFile
      ? `$(file-code) 当前文件 $(chevron-down)`
      : isRunning
        ? `$(circle-filled) ${c.name} $(chevron-down)`
        : `$(play) ${c?.name || "选择启动配置"} $(chevron-down)`;
    statusSelect.tooltip = "IDEA 启动配置：点击切换或新建配置";

    if (ctxRunning) {
      statusRun.text = "$(debug-restart)";
      statusRun.command = "starttool.rerun";
      statusRun.tooltip = `IDEA: 重新运行 ${c!.name}`;
    } else {
      statusRun.text = "$(play)";
      statusRun.command = "starttool.run";
      statusRun.tooltip = c ? `IDEA: 运行 ${c.name}` : "IDEA: 运行所选配置";
    }

    if (totalRunning > 0) {
      statusStop.text =
        totalRunning > 1 ? `$(debug-stop) ${totalRunning}` : "$(debug-stop)";
      statusStop.command = "starttool.stop";
      statusStop.color = new vscode.ThemeColor("errorForeground");
      statusStop.tooltip = isRunning
        ? `IDEA: 终止 ${c!.name} 的进程`
        : "IDEA: 终止所有运行中的进程";
    } else {
      statusStop.text = "$(debug-stop)";
      statusStop.command = undefined;
      statusStop.color = new vscode.ThemeColor("disabledForeground");
      statusStop.tooltip = "IDEA: 停止 / 终止进程（暂无运行进程）";
    }

    panel?.update();
    widget?.update();
  };

  launcher = new Launcher(changed);

  const run = async (c: RunConfig, debug: boolean) => {
    await launcher.launch(c, debug);
    changed();
  };

  const guard =
    (fn: (...args: any[]) => any) =>
    async (...args: any[]) => {
      try {
        await fn(...args);
      } catch (e: any) {
        vscode.window.showErrorMessage(`IDEA Tool: ${e.message}`);
      }
    };

  function findRootForFile(file: string): string | undefined {
    let best: string | undefined;
    for (const r of roots) {
      if (isPathWithin(file, r) && (!best || r.length > best.length)) {
        best = r;
      }
    }
    return best;
  }

  async function analyze(file: string, text: string): Promise<Entry[]> {
    const root = findRootForFile(file);
    if (!root) return [];

    const baseName = path.basename(file);
    if (file.endsWith(".json") && baseName !== "package.json") return [];
    if (SKIP_SOURCE_FILE_RE.test(baseName)) return [];

    let manifest: string | undefined;
    let manifestFile: string | undefined;
    let ctx: DiscoveryContext | undefined;

    if (file.endsWith(".rs")) {
      const cargo = await discoveryCache.findNearestCargoToml(file, root);
      manifest = cargo.manifest;
      manifestFile = cargo.manifestFile;
    } else if (baseName === "package.json") {
      const packageManager = await discoveryCache.detectPackageManager(
        path.dirname(file),
        root,
      );
      ctx = { packageManager };
    } else if (/\.[cm]?[jt]sx?$/.test(file)) {
      ctx = await discoveryCache.findNearestPackageJson(file, root);
    }

    return discoverFile(root, file, text, manifest, manifestFile, ctx);
  }

  let scanGeneration = 0;
  async function discover(pick = false): Promise<void> {
    const generation = ++scanGeneration;
    discoveryCache.clear();
    const [sourceUris, pkgUris] = await Promise.all([
      vscode.workspace.findFiles(SOURCE_GLOB, EXCLUDE_GLOB, 4500),
      vscode.workspace.findFiles(PACKAGE_JSON_GLOB, EXCLUDE_GLOB, 500),
    ]);
    if (generation !== scanGeneration) return;
    const uris = [...pkgUris, ...sourceUris];
    const nextMap = new Map<string, Entry[]>();

    // Bounded concurrency keeps CPU and memory spikes low on large repositories.
    const BATCH_SIZE = 16;
    for (let i = 0; i < uris.length; i += BATCH_SIZE) {
      const batch = await Promise.all(
        uris.slice(i, i + BATCH_SIZE).map(async (uri) => {
          try {
            const fsPath = uri.fsPath;
            const base = path.basename(fsPath);
            if (SKIP_SOURCE_FILE_RE.test(base)) return [];
            const stat = await fs.stat(fsPath);
            if (stat.size > 1024 * 1024) return [];
            return analyze(fsPath, await fs.readFile(fsPath, "utf8"));
          } catch {
            return [];
          }
        }),
      );
      if (generation !== scanGeneration) return;
      for (const fileEntries of batch) {
        if (fileEntries.length) {
          nextMap.set(fileEntries[0].file, fileEntries);
        }
      }
    }

    entriesByFile.clear();
    for (const [k, v] of nextMap) entriesByFile.set(k, v);
    // Release raw Cargo.toml / package.json cache after full discovery completes.
    discoveryCache.clear();
    codeLensCache.clear();
    lensesChanged.fire();
    updateFileEntryContext();
    changed();

    if (pick) {
      // Deduplicate display list by config id so user sees clean unique entries
      const uniqueMap = new Map<string, Entry>();
      for (const list of entriesByFile.values()) {
        for (const e of list) {
          if (!uniqueMap.has(e.config.id)) uniqueMap.set(e.config.id, e);
        }
      }
      const uniqueEntries = Array.from(uniqueMap.values());
      if (!uniqueEntries.length) {
        vscode.window.showInformationMessage(
          "未找到支持的启动入口，可以在启动配置页面手动新建。",
        );
        return;
      }
      const choice = await vscode.window.showQuickPick(
        uniqueEntries.map((e) => ({
          label: e.config.name,
          description: e.config.framework
            ? `${e.config.kind} · ${e.config.framework}`
            : e.config.kind,
          detail: path.relative(e.config.root, e.file),
          entry: e,
        })),
        { placeHolder: "选择入口保存为启动配置（相同入口自动复用）" },
      );
      if (choice) {
        await store.save(choice.entry.config);
        changed();
        panel.open();
      }
    }
  }

  panel = new ConfigPanel(
    context,
    store,
    launcher,
    run,
    (c) => launcher.rerun(c),
    (c) => launcher.stop(c),
    () => discover(true),
    () => {
      currentFile = false;
      void context.workspaceState.update("starttool.currentFile", false);
      changed();
    },
  );

  async function pickActiveFileEntry(): Promise<Entry | undefined> {
    rememberEditor();
    const editor = sourceEditor;
    if (!editor || editor.document.isClosed) return undefined;
    const fsPath = editor.document.uri.fsPath;
    const fresh = await analyze(fsPath, editor.document.getText());
    if (fresh.length) entriesByFile.set(fsPath, fresh);
    else entriesByFile.delete(fsPath);
    if (!fresh.length) return undefined;
    if (fresh.length === 1) return fresh[0];
    const cursorLine = editor.selection.active.line;
    const exact = fresh.find((e) => e.line === cursorLine);
    if (exact) return exact;
    const picked = await vscode.window.showQuickPick(
      fresh.map((e) => ({
        label: e.config.name,
        description: `第 ${e.line + 1} 行`,
        entry: e,
      })),
      { placeHolder: "选择当前文件中的启动入口" },
    );
    return picked?.entry;
  }

  async function resolveTarget(): Promise<RunConfig | undefined> {
    if (!currentFile && store.current()) return store.current();
    const entry = await pickActiveFileEntry();
    if (entry) return store.save(entry.config);
    const activePath = sourceEditor?.document.uri.fsPath;
    if (activePath && (entriesByFile.get(activePath)?.length ?? 0) > 0)
      return undefined;
    vscode.window.showInformationMessage(
      "当前文件没有可运行入口，请选择已有配置或编辑启动配置。",
    );
    return undefined;
  }

  let buildView: BuildView;
  const buildRunner = new BuildRunner(context, store, () => {
    statusBuild.text =
      buildRunner.runningCount > 0 ? "$(sync~spin)" : "$(tools)";
    statusBuild.tooltip =
      buildRunner.runningCount > 0
        ? `IDEA: 正在构建 (${buildRunner.runningCount} 个任务运行中)`
        : "IDEA: 编译项目 (⌘F9 / Ctrl+F9)";
    buildView?.updateStatus();
  });

  const findBuildProject = (id?: string): BuildProject | undefined =>
    id ? buildView.getProjects().find((p) => p.id === id) : undefined;

  async function pickBuildProject(
    placeholder: string,
  ): Promise<BuildProject | undefined> {
    rememberEditor();
    const projects = await buildView.ensureLoaded();
    if (!projects.length) {
      vscode.window.showInformationMessage(
        "未在工作区中找到 Maven / Gradle / Go / Cargo / npm / Python 构建文件。",
      );
      return undefined;
    }
    if (projects.length === 1) return projects[0];
    const activeFile = sourceEditor?.document.uri.fsPath;
    const sorted = [...projects].sort((a, b) => {
      const aMatch = activeFile && isWithinDir(activeFile, a.dir) ? 0 : 1;
      const bMatch = activeFile && isWithinDir(activeFile, b.dir) ? 0 : 1;
      if (aMatch !== bMatch) return aMatch - bMatch;
      // When both contain the active file, prefer the deepest (closest) module first.
      if (aMatch === 0 && a.dir.length !== b.dir.length)
        return b.dir.length - a.dir.length;
      const aRoot = a.isRoot || a.relativeDir === "." ? 0 : 1;
      const bRoot = b.isRoot || b.relativeDir === "." ? 0 : 1;
      return aRoot - bRoot || a.relativeDir.localeCompare(b.relativeDir);
    });
    const picked = await vscode.window.showQuickPick(
      sorted.map((p) => ({
        label: p.name,
        description: `${p.kind}${p.isRoot ? " · (root)" : ""}${p.version ? " · " + p.version : ""}`,
        detail: p.relativeDir,
        project: p,
      })),
      { placeHolder: placeholder },
    );
    return picked?.project;
  }

  async function promptCustomBuild(projectId?: string): Promise<void> {
    const project =
      findBuildProject(projectId) ||
      (await pickBuildProject("选择要执行自定义构建命令的项目"));
    if (!project) return;
    const placeholder =
      project.kind === "maven"
        ? "例如：clean package -DskipTests 或 spring-boot:run"
        : project.kind === "gradle"
          ? "例如：clean build -x test"
          : project.kind === "go"
            ? "例如：build ./... 或 mod tidy"
            : project.kind === "rust"
              ? "例如：build --release 或 clippy"
              : project.kind === "npm"
                ? "例如：run build 或 install"
                : project.kind === "dotnet"
                  ? "例如：build 或 test --no-restore 或 publish -c Release"
                  : "例如：-m pip install -r requirements.txt 或 -m pytest";
    const input = await vscode.window.showInputBox({
      title: `自定义构建命令 (${project.name})`,
      prompt: `在 ${project.relativeDir} 中执行（自动附加默认构建工具前缀与所选工具链环境）`,
      placeHolder: placeholder,
    });
    if (!input?.trim()) return;
    await buildRunner.runCustom(project, input);
  }

  buildView = new BuildView(
    context,
    roots,
    () => buildRunner.skipTests,
    () => buildRunner.runningCount,
    {
      runTask: async (projectId, taskId) => {
        const project = findBuildProject(projectId);
        if (!project) throw new Error("构建项目不存在，请点击刷新");
        const task =
          project.lifecycles.find((t) => t.id === taskId) ||
          project.plugins.flatMap((pl) => pl.goals).find((g) => g.id === taskId);
        if (!task) throw new Error("构建任务不存在");
        await buildRunner.runTask(project, task);
      },
      compileProject: async (projectId) => {
        const project = findBuildProject(projectId);
        if (!project) throw new Error("构建项目不存在，请点击刷新");
        await buildRunner.compileProject(project);
      },
      syncProject: async (projectId) => {
        const project = findBuildProject(projectId);
        if (!project) throw new Error("构建项目不存在，请点击刷新");
        await buildRunner.syncProject(project);
      },
      compileAll: async () => {
        const project = await pickBuildProject("选择要编译的项目 / 模块");
        if (project) await buildRunner.compileProject(project);
      },
      syncAll: async () => {
        const project = await pickBuildProject(
          "选择要加载 / 同步依赖的项目 / 模块",
        );
        if (project) await buildRunner.syncProject(project);
      },
      runCustom: (projectId) => promptCustomBuild(projectId),
      toggleSkipTests: async () => {
        await buildRunner.toggleSkipTests();
      },
      stopAll: () => buildRunner.stopAll(),
      openFile: async (projectId) => {
        const project = findBuildProject(projectId);
        if (!project || !roots.some((r) => isWithinDir(project.file, r))) {
          throw new Error("无效的构建文件路径");
        }
        const doc = await vscode.workspace.openTextDocument(
          vscode.Uri.file(project.file),
        );
        await vscode.window.showTextDocument(doc);
      },
    },
  );

  widget = new RunWidget(
    context,
    store,
    launcher,
    () => currentFile,
    toolbarConfig,
  );
  const debugTree = new DebugTree(context);
  const debugPanel = new DebugPanel(context);

  context.subscriptions.push(
    statusBuild,
    statusSelect,
    statusRun,
    statusDebug,
    statusStop,
    launcher,
    buildRunner,
    buildView,
    panel,
    widget,
    vscode.window.registerWebviewViewProvider("starttool.runWidget", widget),
    vscode.window.registerWebviewViewProvider("starttool.buildTree", buildView),
    lensesChanged,
    debugTree,
    debugPanel,
    vscode.window.registerWebviewViewProvider(
      "starttool.debugPanel",
      debugPanel,
    ),
    vscode.window.registerTreeDataProvider("starttool.debugger", debugTree),
    vscode.languages.registerCodeLensProvider(
      [
        { scheme: "file", pattern: SOURCE_GLOB },
        { scheme: "file", pattern: PACKAGE_JSON_GLOB },
      ],
      {
        onDidChangeCodeLenses: lensesChanged.event,
        async provideCodeLenses(doc) {
          if (
            !vscode.workspace
              .getConfiguration("starttool")
              .get("gutterIcons", true)
          ) {
            return [];
          }
          const fsPath = doc.uri.fsPath;
          if (doc.lineCount > 25000) return [];
          const cached = codeLensCache.get(fsPath);
          if (cached && cached.version === doc.version) {
            return cached.lenses;
          }
          const prev = entriesByFile.get(fsPath) || [];
          const fresh = await analyze(fsPath, doc.getText());
          const changedFile = entriesSignature(prev) !== entriesSignature(fresh);
          if (fresh.length) entriesByFile.set(fsPath, fresh);
          else entriesByFile.delete(fsPath);

          const lenses = buildCodeLenses(fresh);
          codeLensCache.set(fsPath, { version: doc.version, lenses });
          if (changedFile) {
            updateFileEntryContext();
            if (currentFile && sourceEditor?.document.uri.fsPath === fsPath) {
              changed();
            }
          }
          return lenses;
        },
      },
    ),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      codeLensCache.delete(doc.uri.fsPath);
    }),
    vscode.commands.registerCommand("starttool.open", () => panel.open()),
    vscode.commands.registerCommand(
      "starttool.select",
      guard(async () => {
        const runButton = {
          iconPath: new vscode.ThemeIcon("play"),
          tooltip: "运行",
        };
        const debugButton = {
          iconPath: new vscode.ThemeIcon("debug-alt"),
          tooltip: "调试",
        };
        const stopButton = {
          iconPath: new vscode.ThemeIcon("debug-stop"),
          tooltip: "终止进程",
        };
        const editButton = {
          iconPath: new vscode.ThemeIcon("settings-gear"),
          tooltip: "编辑配置",
        };
        interface Item extends vscode.QuickPickItem {
          id: string;
        }
        const picker = vscode.window.createQuickPick<Item>();
        picker.title = "IDEA 运行 / 调试配置";
        picker.placeholder = "选择配置，或点击右侧运行 / 调试 / 编辑按钮";
        picker.matchOnDescription = true;
        picker.matchOnDetail = true;
        picker.items = [
          ...store.configs.map((c) => ({
            label: `${launcher.running(c.id) ? "$(circle-filled) " : "$(play) "}${c.name}`,
            description: `${c.kind}${c.framework ? " · " + c.framework : ""}`,
            detail: c.mainClass || c.entry || c.command || "",
            id: c.id,
            buttons: [
              runButton,
              debugButton,
              ...(launcher.running(c.id) ? [stopButton] : []),
              editButton,
            ],
          })),
          {
            label: "",
            kind: vscode.QuickPickItemKind.Separator,
            id: "__separator",
          },
          {
            label: "$(file-code) 当前文件",
            id: "__file",
            buttons: [runButton, debugButton, editButton],
          },
          { label: "$(settings-gear) 编辑配置…", id: "__edit" },
          { label: "$(search) 自动识别项目入口…", id: "__discover" },
        ];
        picker.activeItems = picker.items.filter(
          (item) => item.id === (currentFile ? "__file" : store.selected),
        );
        await new Promise<void>((resolve) => {
          const accept = guard(
            async (item: Item, button?: vscode.QuickInputButton) => {
              picker.hide();
              if (item.id === "__edit") {
                panel.open();
                return;
              }
              if (item.id === "__discover") {
                await discover(true);
                return;
              }
              await vscode.commands.executeCommand(
                "starttool.configAction",
                item.id,
                button === stopButton
                  ? "stop"
                  : button === editButton
                    ? "edit"
                    : button === debugButton
                      ? "debug"
                      : button === runButton
                        ? "run"
                        : "select",
              );
            },
          );
          const subscriptions = [
            picker.onDidAccept(() => {
              const item = picker.selectedItems[0];
              if (item) void accept(item);
            }),
            picker.onDidTriggerItemButton(({ item, button }) =>
              void accept(item, button),
            ),
            picker.onDidHide(() => {
              subscriptions.forEach((d) => d.dispose());
              picker.dispose();
              resolve();
            }),
          ];
          picker.show();
        });
      }),
    ),
    vscode.commands.registerCommand(
      "starttool.run",
      guard(async () => {
        const c = await resolveTarget();
        if (c) await run(c, false);
      }),
    ),
    vscode.commands.registerCommand(
      "starttool.rerun",
      guard(async () => {
        const c = await resolveTarget();
        if (c) {
          await launcher.rerun(c);
          changed();
        }
      }),
    ),
    vscode.commands.registerCommand(
      "starttool.debug",
      guard(async () => {
        const c = await resolveTarget();
        if (c) await run(c, true);
      }),
    ),
    vscode.commands.registerCommand(
      "starttool.stop",
      guard(async () => {
        const c = toolbarConfig();
        if (c && launcher.running(c.id)) await launcher.stop(c);
        else await launcher.stop(undefined);
        changed();
      }),
    ),
    vscode.commands.registerCommand(
      "starttool.discover",
      guard(() => discover(true)),
    ),
    vscode.commands.registerCommand(
      "starttool.runFileEntry",
      guard(async () => {
        const entry = await pickActiveFileEntry();
        if (!entry) return;
        const saved = await store.save(entry.config);
        changed();
        await run(saved, false);
      }),
    ),
    vscode.commands.registerCommand(
      "starttool.debugFileEntry",
      guard(async () => {
        const entry = await pickActiveFileEntry();
        if (!entry) return;
        const saved = await store.save(entry.config);
        changed();
        await run(saved, true);
      }),
    ),
    vscode.commands.registerCommand(
      "starttool.configAction",
      guard(async (id: string, action: string) => {
        if (action === "stop") {
          const target =
            id === "__file"
              ? toolbarConfig()
              : store.configs.find((c) => c.id === id);
          if (target) await launcher.stop(target);
          changed();
          return;
        }
        currentFile = id === "__file";
        if (!currentFile && !store.configs.some((c) => c.id === id))
          throw new Error("启动配置不存在");
        await context.workspaceState.update("starttool.currentFile", currentFile);
        if (!currentFile) await store.select(id);
        changed();
        if (action === "select") return;
        if (action === "edit") {
          if (currentFile && !(await resolveTarget())) return;
          changed();
          panel.open();
          return;
        }
        const c = await resolveTarget();
        if (!c) return;
        if (action === "rerun") await launcher.rerun(c);
        else if (action === "run" || action === "debug")
          await run(c, action === "debug");
        changed();
      }),
    ),
    vscode.commands.registerCommand("starttool.debugRefresh", () =>
      debugTree.refresh(),
    ),
    vscode.commands.registerCommand(
      "starttool.buildProject",
      guard(async () => {
        const project = await pickBuildProject("选择要编译的项目 / 模块");
        if (project) await buildRunner.compileProject(project);
      }),
    ),
    vscode.commands.registerCommand(
      "starttool.syncDependencies",
      guard(async () => {
        const project = await pickBuildProject(
          "选择要加载 / 同步依赖的项目 / 模块",
        );
        if (project) await buildRunner.syncProject(project);
      }),
    ),
    vscode.commands.registerCommand(
      "starttool.openBuildView",
      guard(async () => {
        await vscode.commands.executeCommand(
          "workbench.view.extension.starttool-build",
        );
      }),
    ),
    vscode.commands.registerCommand(
      "starttool.buildRefresh",
      guard(async () => {
        await buildView.refresh();
      }),
    ),
    vscode.commands.registerCommand(
      "starttool.buildCustomCommand",
      guard(async () => {
        await promptCustomBuild();
      }),
    ),
    vscode.commands.registerCommand(
      "starttool.toggleSkipTests",
      guard(async () => {
        await buildRunner.toggleSkipTests();
      }),
    ),
    vscode.commands.registerCommand(
      "starttool.buildStop",
      guard(() => {
        buildRunner.stopAll();
      }),
    ),
    vscode.commands.registerCommand(
      "starttool.runEntry",
      guard(async (e: Entry, debug = false) => {
        if (!e?.config || !roots.includes(e.config.root))
          throw new Error("无效的项目入口");
        const saved = await store.save(e.config);
        currentFile = false;
        await context.workspaceState.update("starttool.currentFile", false);
        changed();
        await run(saved, debug);
      }),
    ),
    vscode.commands.registerCommand(
      "starttool.editEntry",
      guard(async (e: Entry) => {
        if (!e?.config || !roots.includes(e.config.root))
          throw new Error("无效的项目入口");
        await store.save(e.config);
        currentFile = false;
        await context.workspaceState.update("starttool.currentFile", false);
        changed();
        panel.open();
      }),
    ),
    vscode.window.onDidChangeVisibleTextEditors(() => {
      updateFileEntryContext();
    }),
    vscode.window.onDidChangeActiveTextEditor(() => {
      rememberEditor();
      updateFileEntryContext();
      if (currentFile) changed();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration("starttool")) return;
      codeLensCache.clear();
      lensesChanged.fire();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      vscode.window.showInformationMessage(
        "工作区文件夹已变化，请重新加载窗口以更新启动配置。",
      );
    }),
  );

  const watcher = vscode.workspace.createFileSystemWatcher(
    "**/{.idea,.run}/**/*.xml",
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reload = (uri?: vscode.Uri) => {
    if (uri) {
      if (!isRelevantIdeaXml(uri.fsPath)) return;
      if (store.isOwnRecentWrite(uri.fsPath)) return;
    }
    if (timer) clearTimeout(timer);
    timer = setTimeout(
      () =>
        void guard(async () => {
          const didChange = await store.reload();
          if (didChange) {
            changed();
            lensesChanged.fire();
          }
        })(),
      350,
    );
  };
  const buildWatcher = vscode.workspace.createFileSystemWatcher(
    "**/{pom.xml,build.gradle,build.gradle.kts,go.mod,Cargo.toml,package.json,pyproject.toml,requirements.txt}",
  );
  let buildTimer: ReturnType<typeof setTimeout> | undefined;
  const reloadBuild = (uri?: vscode.Uri) => {
    if (uri && shouldSkipBuildPath(uri.fsPath)) return;
    if (buildTimer) clearTimeout(buildTimer);
    buildTimer = setTimeout(() => {
      discoveryCache.clear();
      buildView.invalidate();
    }, 450);
  };
  let discoverTimer: ReturnType<typeof setTimeout> | undefined;
  context.subscriptions.push(
    watcher,
    watcher.onDidChange(reload),
    watcher.onDidCreate(reload),
    watcher.onDidDelete(reload),
    buildWatcher,
    buildWatcher.onDidChange(reloadBuild),
    buildWatcher.onDidCreate(reloadBuild),
    buildWatcher.onDidDelete(reloadBuild),
    {
      dispose() {
        if (timer) clearTimeout(timer);
        if (buildTimer) clearTimeout(buildTimer);
        if (discoverTimer) clearTimeout(discoverTimer);
        discoveryCache.clear();
        entriesByFile.clear();
        codeLensCache.clear();
      },
    },
  );

  changed();
  if (vscode.workspace.getConfiguration("starttool").get("autoDiscover", true)) {
    // Defer full-workspace entry discovery slightly so startup avoids competing with language servers.
    discoverTimer = setTimeout(() => {
      discoverTimer = undefined;
      void discover().catch((e) =>
        vscode.window.showErrorMessage(`识别入口失败: ${e.message}`),
      );
    }, 1500);
  }
}

