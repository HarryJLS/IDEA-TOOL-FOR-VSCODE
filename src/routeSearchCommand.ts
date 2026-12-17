import * as vscode from "vscode";
import { createHash } from "node:crypto";
import path from "node:path";
import { combineRouteExcludes, RouteIndex, RouteIndexResult, ROUTE_EXCLUDE_GLOBS, ROUTE_EXCLUDED_DIRECTORIES, ROUTE_FILE_GLOB, RouteScanCancelled } from "./routeIndex";
import { matchRoutes, RouteEntry } from "./routeSearch";

interface RouteItem extends vscode.QuickPickItem {
  route?: RouteEntry;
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
    let scanToken: vscode.CancellationTokenSource | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    const subscriptions: vscode.Disposable[] = [];

    const render = () => {
      if (closed || !result) return;
      const maxResults = Math.max(1, vscode.workspace.getConfiguration("starttool.routeSearch").get<number>("maxResults", 200));
      const matches = matchRoutes(result.routes, picker.value);
      const notes = [
        result.limited ? "达到文件上限，可调整 maxFiles" : "",
        result.skippedCount ? `${result.skippedCount} 个文件无法读取或过大` : "",
      ].filter(Boolean);
      picker.title = `IDEA 路由检索 · ${matches.length} / ${result.routes.length} 个路由${matches.length > maxResults ? ` · 显示前 ${maxResults} 项` : ""}${notes.length ? ` · ${notes.join(" · ")}` : ""}`;
      picker.items = matches.length ? matches.slice(0, maxResults).map(({ route }) => ({
        label: `${route.method} ${route.fullPath}`,
        description: [route.container, route.handler].filter(Boolean).join("#") || route.framework,
        detail: `${vscode.workspace.asRelativePath(vscode.Uri.file(route.file), true)}:${route.line + 1} · ${route.framework}`,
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
      if (force) index.clear();
      picker.busy = true;
      try {
        const config = vscode.workspace.getConfiguration("starttool.routeSearch");
        const next = await index.scan({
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
          readFile: async (file, cachedVersion) => {
            const uri = vscode.Uri.file(file);
            const document = vscode.workspace.textDocuments.find((doc) => doc.uri.toString() === uri.toString());
            if (document && !document.isClosed) {
              const text = document.getText();
              if (Buffer.byteLength(text, "utf8") > 1024 * 1024) throw new Error("File too large");
              const version = `document:${createHash("sha1").update(text).digest("hex")}`;
              return version === cachedVersion ? { version } : { version, text };
            }
            const stat = await vscode.workspace.fs.stat(uri);
            if (stat.size > 1024 * 1024) throw new Error("File too large");
            const version = `disk:${stat.mtime}:${stat.size}`;
            if (version === cachedVersion) return { version };
            return { version, text: Buffer.from(await vscode.workspace.fs.readFile(uri)).toString("utf8") };
          },
        }, current.token, Math.max(1, config.get<number>("maxFiles", 20000)));
        if (closed || current.token.isCancellationRequested) return;
        result = next;
        render();
      } catch (error) {
        if (closed || current.token.isCancellationRequested || error instanceof RouteScanCancelled) return;
        const message = error instanceof Error ? error.message : String(error);
        result = undefined;
        picker.items = [{ label: "路由索引失败", detail: message, alwaysShow: true }];
      } finally {
        if (!closed && scanToken === current) picker.busy = false;
      }
    };
    const scheduleScan = () => {
      if (closed) return;
      // Cancel immediately so stale results cannot overwrite a newer edit.
      scanToken?.cancel();
      picker.busy = true;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timer = undefined; void scan(); }, 250);
    };
    const sourceChanged = (uri: vscode.Uri) => {
      const folder = vscode.workspace.getWorkspaceFolder(uri);
      if (!folder) return;
      const relative = path.relative(folder.uri.fsPath, uri.fsPath);
      if (relative.split(path.sep).some((segment) => ROUTE_EXCLUDED_DIRECTORIES.has(segment))) return;
      index.invalidate(uri.fsPath);
      scheduleScan();
    };
    subscriptions.push(
      picker.onDidChangeValue(render),
      picker.onDidTriggerButton(() => { if (timer) clearTimeout(timer); void scan(true); }),
      picker.onDidTriggerItemButton(({ item }) => {
        if (item.route) void vscode.env.clipboard.writeText(`${item.route.method} ${item.route.fullPath}`).then(undefined, (error) => {
          void vscode.window.showErrorMessage(`IDEA 路由复制失败: ${error instanceof Error ? error.message : String(error)}`);
        });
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
      vscode.workspace.onDidChangeWorkspaceFolders(scheduleScan),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (["starttool.routeSearch", "search.exclude", "files.exclude"].some((key) => event.affectsConfiguration(key))) scheduleScan();
      }),
    );
    const watcher = vscode.workspace.createFileSystemWatcher(ROUTE_FILE_GLOB);
    subscriptions.push(watcher, watcher.onDidCreate(sourceChanged), watcher.onDidChange(sourceChanged), watcher.onDidDelete(sourceChanged));
    picker.show();
    return scan();
  }), { dispose: () => { activePicker?.hide(); index.clear(); } });
}
