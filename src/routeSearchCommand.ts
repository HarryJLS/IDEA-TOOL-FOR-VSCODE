import * as vscode from "vscode";
import path from "node:path";
import { combineRouteExcludes, RouteFile, RouteIndex, RouteIndexResult, ROUTE_EXCLUDE_GLOBS, ROUTE_EXCLUDED_DIRECTORIES, ROUTE_FILE_GLOB, RouteScanCancelled } from "./routeIndex";
import { matchRoutes, RouteEntry } from "./routeSearch";
import { createRouteExternalConstantsProvider, resetRouteExternalConstants } from "./routeExternalConfig";

interface RouteItem extends vscode.QuickPickItem {
  route?: RouteEntry;
}

const documentIds = new WeakMap<vscode.TextDocument, number>();
let nextDocumentId = 1;
function getDocumentId(document: vscode.TextDocument): number {
  let id = documentIds.get(document);
  if (id === undefined) {
    id = nextDocumentId++;
    documentIds.set(document, id);
  }
  return id;
}

function buildOpenDocsMap(): Map<string, vscode.TextDocument> {
  const map = new Map<string, vscode.TextDocument>();
  for (const doc of vscode.workspace.textDocuments) {
    if (!doc.isClosed) map.set(doc.uri.fsPath, doc);
  }
  return map;
}

export function registerRouteSearch(context: vscode.ExtensionContext): void {
  const index = new RouteIndex();
  let activePicker: vscode.QuickPick<RouteItem> | undefined;
  context.subscriptions.push(vscode.commands.registerCommand("starttool.searchRoutes", (query?: string) => {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage("请先信任工作区，再检索路由");
      return;
    }
    if (!vscode.workspace.workspaceFolders?.length) {
      void vscode.window.showInformationMessage("请先打开项目文件夹，再检索路由");
      return;
    }
    if (activePicker) {
      if (typeof query === "string") activePicker.value = query;
      activePicker.show();
      return;
    }

    const picker = vscode.window.createQuickPick<RouteItem>();
    activePicker = picker;
    picker.title = "IDEA 路由检索";
    picker.placeholder = "输入完整路由、URL、GET /api/users/123 或控制器 / 方法名";
    picker.matchOnDescription = false;
    picker.matchOnDetail = false;
    const refreshButton = { iconPath: new vscode.ThemeIcon("refresh"), tooltip: "重新索引路由" };
    const copyButton = { iconPath: new vscode.ThemeIcon("copy"), tooltip: "复制请求方法和完整路由" };
    picker.buttons = [refreshButton];
    const editor = vscode.window.activeTextEditor;
    picker.value = typeof query === "string" ? query : editor && !editor.selection.isEmpty
      ? editor.document.getText(editor.selection).slice(0, 1000).trim() : "";
    let result: RouteIndexResult | undefined;
    let relativePathCache = new Map<string, string>();
    let cachedMaxResults = Math.max(1, vscode.workspace.getConfiguration("starttool.routeSearch").get<number>("maxResults", 200));
    let scanToken: vscode.CancellationTokenSource | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let dirtyFiles = new Map<string, RouteFile>();
    let needsFullScan = false;
    let closed = false;
    const subscriptions: vscode.Disposable[] = [];

    const readFileWithOpenDocs = (openDocs: Map<string, vscode.TextDocument>) =>
      async (file: string, cachedVersion?: string): Promise<{ version: string; text?: string }> => {
        const document = openDocs.get(file);
        if (document && !document.isClosed) {
          const version = `doc:${getDocumentId(document)}:${document.version}`;
          if (version === cachedVersion) return { version };
          const text = document.getText();
          if (Buffer.byteLength(text, "utf8") > 1024 * 1024) throw new Error("File too large");
          return { version, text };
        }
        const uri = vscode.Uri.file(file);
        const stat = await vscode.workspace.fs.stat(uri);
        if (stat.size > 1024 * 1024) throw new Error("File too large");
        const version = `disk:${stat.mtime}:${stat.size}`;
        if (version === cachedVersion) return { version };
        return { version, text: Buffer.from(await vscode.workspace.fs.readFile(uri)).toString("utf8") };
      };

    const getRelativePath = (file: string): string => {
      let rel = relativePathCache.get(file);
      if (rel === undefined) {
        rel = vscode.workspace.asRelativePath(vscode.Uri.file(file), true);
        relativePathCache.set(file, rel);
      }
      return rel;
    };

    const render = () => {
      if (closed || !result) return;
      const maxResults = cachedMaxResults;
      const matches = matchRoutes(result.routes, picker.value);
      const partialCount = result.routes.reduce((total, route) => total + (route.partial ? 1 : 0), 0);
      const notes = [
        result.limited ? "达到文件上限，可调整 maxFiles" : "",
        result.skippedCount ? `${result.skippedCount} 个文件无法读取或过大` : "",
        partialCount ? `${partialCount} 条含未解析常量` : "",
      ].filter(Boolean);
      picker.title = `IDEA 路由检索 · ${matches.length} / ${result.routes.length} 个路由${matches.length > maxResults ? ` · 显示前 ${maxResults} 项` : ""}${notes.length ? ` · ${notes.join(" · ")}` : ""}`;
      picker.items = matches.length ? matches.slice(0, maxResults).map(({ route }) => ({
        // 含未解析常量（定义在 jar 依赖等工作区外）的路由以 {常量名} 占位展示并加告警图标
        label: `${route.partial ? "$(warning) " : ""}${route.method} ${route.fullPath}`,
        description: `${[route.container, route.handler].filter(Boolean).join("#") || route.framework}${route.partial ? " · 常量未解析" : ""}`,
        detail: `${getRelativePath(route.file)}:${route.line + 1} · ${route.framework}${route.unresolvedRefs?.length ? ` · 未解析常量: ${route.unresolvedRefs.join("、")}` : ""}`,
        // Native text filtering cannot match a concrete URL against a parameterized route.
        alwaysShow: true,
        buttons: [copyButton],
        route,
      })) : [{
        label: result.routes.length ? "没有匹配的路由" : "未识别到路由",
        detail: result.routes.length ? "试试路由片段、请求方法或处理函数名" : "检查框架、搜索排除设置，或点击刷新重新索引",
        alwaysShow: true,
      }];
      picker.activeItems = picker.items.slice(0, 1);
    };

    const scan = async (force = false) => {
      scanToken?.cancel();
      scanToken?.dispose();
      const current = new vscode.CancellationTokenSource();
      scanToken = current;
      const pendingChanges = [...dirtyFiles.values()];
      const incremental = !force && !needsFullScan && !!result && pendingChanges.length > 0;
      dirtyFiles.clear();
      needsFullScan = false;
      if (force) {
        index.clear();
        relativePathCache = new Map();
      }
      picker.busy = true;
      try {
        const config = vscode.workspace.getConfiguration("starttool.routeSearch");
        cachedMaxResults = Math.max(1, config.get<number>("maxResults", 200));
        const openDocs = buildOpenDocsMap();
        const readFile = readFileWithOpenDocs(openDocs);
        // jar 依赖中的常量由外部提供者兜底，未启用时保持原有行为
        const external = createRouteExternalConstantsProvider(context);
        const next = incremental
          ? await index.refreshFiles(pendingChanges, readFile, current.token, external)
          : await index.scan({
            listFiles: async (limit) => {
              const files = [];
              for (const folder of vscode.workspace.workspaceFolders ?? []) {
                const excludes = [...ROUTE_EXCLUDE_GLOBS];
                for (const section of ["files", "search"]) {
                  const settings = vscode.workspace.getConfiguration(section, folder.uri).get<Record<string, unknown>>("exclude", {});
                  excludes.push(...Object.keys(settings).filter((key) => settings[key] === true));
                }
                const uris = await vscode.workspace.findFiles(
                  new vscode.RelativePattern(folder, ROUTE_FILE_GLOB),
                  combineRouteExcludes(excludes), limit - files.length, current.token,
                );
                files.push(...uris.map((uri) => ({ file: uri.fsPath, root: folder.uri.toString() })));
                if (files.length >= limit || current.token.isCancellationRequested) break;
              }
              return files;
            },
            readFile,
          }, current.token, Math.max(1, config.get<number>("maxFiles", 20000)), external);
        if (closed || current.token.isCancellationRequested) return;
        result = next;
        render();
      } catch (error) {
        if (closed || current.token.isCancellationRequested || error instanceof RouteScanCancelled) return;
        const message = error instanceof Error ? error.message : String(error);
        result = undefined;
        picker.items = [{ label: "路由索引失败", detail: message, alwaysShow: true }];
      } finally {
        if (!closed && scanToken === current && !timer) picker.busy = false;
      }
    };
    const scheduleScan = (full = false) => {
      if (closed) return;
      if (full) needsFullScan = true;
      // Cancel immediately so stale results cannot overwrite a newer edit.
      scanToken?.cancel();
      picker.busy = true;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timer = undefined; void scan(); }, 250);
    };
    const sourceChanged = (uri: vscode.Uri, structural = false) => {
      const folder = vscode.workspace.getWorkspaceFolder(uri);
      if (!folder) return;
      const relative = path.relative(folder.uri.fsPath, uri.fsPath);
      if (relative.split(path.sep).some((segment) => ROUTE_EXCLUDED_DIRECTORIES.has(segment))) return;
      const known = index.hasFile(uri.fsPath);
      index.invalidate(uri.fsPath);
      if (structural || !known) {
        scheduleScan(true);
      } else {
        dirtyFiles.set(uri.fsPath, { file: uri.fsPath, root: folder.uri.toString() });
        scheduleScan(false);
      }
    };
    subscriptions.push(
      picker.onDidChangeValue(render),
      picker.onDidTriggerButton(() => {
        // 手动重新索引：同时丢弃 jar 常量缓存，确保拿到最新的依赖版本
        if (timer) clearTimeout(timer);
        resetRouteExternalConstants();
        void scan(true);
      }),
      picker.onDidTriggerItemButton(({ item }) => {
        const route = item.route;
        if (!route) return;
        void vscode.env.clipboard.writeText(`${route.method} ${route.fullPath}`).then(undefined, (error) => {
          void vscode.window.showErrorMessage(`IDEA 路由复制失败: ${error instanceof Error ? error.message : String(error)}`);
        });
        // 复制含占位符的路由时提示手动替换，避免误以为可直接调用
        if (route.partial) {
          void vscode.window.showWarningMessage(`路由含未解析常量 ${(route.unresolvedRefs ?? []).join("、")}，已按 {常量名} 占位复制，请手动替换`);
        }
      }),
      picker.onDidAccept(() => {
        if (picker.busy || timer) return;
        const route = picker.selectedItems[0]?.route;
        if (!route) return;
        picker.hide();
        void (async () => {
          try {
            const document = await vscode.workspace.openTextDocument(vscode.Uri.file(route.file));
            const line = Math.min(route.line, document.lineCount - 1);
            const selection = new vscode.Range(line, 0, line, 0);
            const target = await vscode.window.showTextDocument(document, { preview: false, selection });
            target.revealRange(selection, vscode.TextEditorRevealType.InCenter);
          } catch (error) {
            void vscode.window.showErrorMessage(`IDEA 路由跳转失败: ${error instanceof Error ? error.message : String(error)}`);
          }
        })();
      }),
      picker.onDidHide(() => {
        closed = true;
        activePicker = undefined;
        scanToken?.cancel();
        scanToken?.dispose();
        if (timer) clearTimeout(timer);
        for (const subscription of subscriptions) subscription.dispose();
        picker.dispose();
      }),
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (event.contentChanges.length && /\.(?:java|kt|go|rs|py|[cm]?[jt]sx?|ya?ml|properties)$/i.test(event.document.fileName)) sourceChanged(event.document.uri);
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        // 工作区变化后 pom 依赖可能不同，重新读取声明的版本
        resetRouteExternalConstants();
        scheduleScan(true);
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("starttool.routeSearch.jarConstants")) {
          // jar 常量配置变化：清空扫描缓存后重新索引
          resetRouteExternalConstants();
        }
        if (["starttool.routeSearch", "search.exclude", "files.exclude"].some((key) => event.affectsConfiguration(key))) scheduleScan(true);
      }),
    );
    const watcher = vscode.workspace.createFileSystemWatcher(ROUTE_FILE_GLOB);
    subscriptions.push(
      watcher,
      watcher.onDidCreate((uri) => sourceChanged(uri, true)),
      watcher.onDidChange((uri) => sourceChanged(uri, false)),
      watcher.onDidDelete((uri) => sourceChanged(uri, true)),
    );
    picker.show();
    return scan();
  }), { dispose: () => { activePicker?.hide(); index.clear(); } });
}
