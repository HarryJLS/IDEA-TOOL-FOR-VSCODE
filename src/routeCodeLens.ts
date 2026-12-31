import * as vscode from "vscode";
import path from "node:path";
import {
  combineRouteExcludes,
  ROUTE_EXCLUDE_GLOBS,
  ROUTE_EXCLUDED_DIRECTORIES,
  ROUTE_FILE_GLOB,
  RouteFile,
  RouteIndex,
  RouteScanCancelled,
} from "./routeIndex";
import { parseFileRoutes } from "./routeParsers";
import {
  collectConstantReferences,
  FileRouteAnalysis,
  resolveWorkspaceRoutes,
  RouteEntry,
} from "./routeSearch";
import { createRouteExternalConstantsProvider, resetRouteExternalConstants } from "./routeExternalConfig";

export type RouteCopyFormat = "path" | "methodAndPath";

export interface RouteLensGroup {
  line: number;
  title: string;
  tooltip: string;
  /** Non-empty when clicking directly copies a single route string; otherwise QuickPick choices. */
  directCopyText?: string;
  choices: Array<{ label: string; copyText: string; detail: string }>;
  /** 常量引用未能解析时给出提示，路径中以 {常量名} 占位。 */
  unresolvedRefs?: string[];
}

const ROUTE_CODE_LENS_SELECTOR: vscode.DocumentSelector = [
  { scheme: "file", language: "java" },
  { scheme: "file", language: "kotlin" },
  { scheme: "file", language: "go" },
  { scheme: "file", language: "python" },
  { scheme: "file", language: "rust" },
  { scheme: "file", language: "typescript" },
  { scheme: "file", language: "typescriptreact" },
  { scheme: "file", language: "javascript" },
  { scheme: "file", language: "javascriptreact" },
];

const ROUTE_SOURCE_EXT_RE = /\.(?:java|kt|go|rs|py|[cm]?[jt]sx?|ya?ml|properties)$/i;
const MAX_ROUTE_FILE_BYTES = 1024 * 1024;

function formatCopyText(route: RouteEntry, copyFormat: RouteCopyFormat): string {
  if (copyFormat === "methodAndPath") {
    return route.method === "ANY" ? route.fullPath : `${route.method} ${route.fullPath}`;
  }
  return route.fullPath;
}

/**
 * Pure grouping & formatting for per-line route copy CodeLens items.
 * Merges multiple HTTP methods sharing the same path on one line (e.g. Rust `.route("/todos", get(..).post(..))`)
 * and collapses 3+ distinct paths on the same line into a QuickPick button.
 */
export function buildRouteLensGroups(
  routes: readonly RouteEntry[],
  copyFormat: RouteCopyFormat = "path",
): RouteLensGroup[] {
  const byLine = new Map<number, RouteEntry[]>();
  for (const route of routes) {
    let list = byLine.get(route.line);
    if (!list) {
      list = [];
      byLine.set(route.line, list);
    }
    list.push(route);
  }

  const groups: RouteLensGroup[] = [];
  const sortedLines = [...byLine.keys()].sort((a, b) => a - b);

  for (const line of sortedLines) {
    const lineRoutes = byLine.get(line)!;
    // Deduplicate by copyText while collecting all HTTP methods sharing that copyText
    const byCopyText = new Map<
      string,
      {
        methods: Set<string>;
        fullPath: string;
        framework: string;
        copyText: string;
        unresolvedRefs: string[];
      }
    >();
    for (const r of lineRoutes) {
      const copyText = formatCopyText(r, copyFormat);
      let entry = byCopyText.get(copyText);
      if (!entry) {
        entry = {
          methods: new Set<string>(),
          fullPath: r.fullPath,
          framework: r.framework,
          copyText,
          unresolvedRefs: [],
        };
        byCopyText.set(copyText, entry);
      }
      entry.methods.add(r.method);
      for (const ref of r.unresolvedRefs ?? []) {
        if (!entry.unresolvedRefs.includes(ref)) entry.unresolvedRefs.push(ref);
      }
    }

    const unique = [...byCopyText.values()];
    if (unique.length === 0) continue;

    const methodPrefixOf = (item: { methods: Set<string> }) =>
      item.methods.size === 1 && item.methods.has("ANY")
        ? ""
        : `${[...item.methods].join("/")} `;
    // 常量定义在工作区外（jar 依赖）时路径含 {常量名} 占位符，需要在标题与提示中显式告知
    const unresolvedNote = (refs: readonly string[]) =>
      refs.length
        ? `常量未解析：${refs.join("、")}；路径中以 {常量名} 占位，复制后需手动替换`
        : undefined;

    if (unique.length <= 2) {
      for (const item of unique) {
        const methodPrefix = methodPrefixOf(item);
        const note = unresolvedNote(item.unresolvedRefs);
        groups.push({
          line,
          title: `$(copy) ${item.unresolvedRefs.length ? "$(warning) " : ""}${methodPrefix}${item.fullPath}`,
          tooltip: note ? `${note}。点击复制: ${item.copyText}` : `点击复制完整接口路由: ${item.copyText}`,
          directCopyText: item.copyText,
          choices: [
            {
              label: `${methodPrefix}${item.fullPath}`,
              copyText: item.copyText,
              detail: note ? `${item.framework} · ${item.unresolvedRefs.join("、")} 未解析` : item.framework,
            },
          ],
          ...(item.unresolvedRefs.length ? { unresolvedRefs: item.unresolvedRefs } : {}),
        });
      }
    } else {
      const choices = unique.map((item) => {
        const methodPrefix = methodPrefixOf(item);
        return {
          label: `${methodPrefix}${item.fullPath}`,
          copyText: item.copyText,
          detail: item.unresolvedRefs.length
            ? `${item.framework} · ${item.unresolvedRefs.join("、")} 未解析`
            : item.framework,
        };
      });
      const allRefs = [...new Set(unique.flatMap((item) => item.unresolvedRefs))];
      groups.push({
        line,
        title: `$(copy) ${allRefs.length ? "$(warning) " : ""}复制路由 (${choices.length} 个)…`,
        tooltip: allRefs.length
          ? `${unresolvedNote(allRefs)}。点击选择要复制的完整接口路由`
          : "点击选择要复制的完整接口路由",
        choices,
        ...(allRefs.length ? { unresolvedRefs: allRefs } : {}),
      });
    }
  }

  return groups;
}

function getRouteCodeLensConfig(): { enabled: boolean; copyFormat: RouteCopyFormat } {
  const cfg = vscode.workspace.getConfiguration("starttool.routeCodeLens");
  const rawFormat = cfg.get<string>("copyFormat", "path");
  return {
    enabled: cfg.get<boolean>("enabled", true),
    copyFormat: rawFormat === "methodAndPath" ? "methodAndPath" : "path",
  };
}

function isExcludedRelativePath(folderPath: string, filePath: string): boolean {
  const relative = path.relative(folderPath, filePath);
  return relative.split(path.sep).some((seg) => ROUTE_EXCLUDED_DIRECTORIES.has(seg));
}

export function registerRouteCodeLens(context: vscode.ExtensionContext): void {
  const index = new RouteIndex();
  const lensesChanged = new vscode.EventEmitter<void>();

  let hasWorkspaceScan = false;
  let scanningPromise: Promise<void> | undefined;
  let scanCts: vscode.CancellationTokenSource | undefined;
  let routesByFile = new Map<string, RouteEntry[]>();
  let singleFileCache = new Map<string, { version: number; rawCount: number; routes: RouteEntry[] }>();
  /** 单文件快速路径下已解析到的 jar 常量（未尝试过为 undefined）。 */
  let singleFileExternal = new Map<string, Record<string, string>>();
  let externalPending = new Set<string>();
  let dirtyFiles = new Map<string, RouteFile>();
  let needsFullScan = false;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let listenersInitialized = false;
  let fsWatcherInitialized = false;

  const rebuildRoutesByFile = (routes: readonly RouteEntry[]): void => {
    const next = new Map<string, RouteEntry[]>();
    for (const r of routes) {
      let list = next.get(r.file);
      if (!list) {
        list = [];
        next.set(r.file, list);
      }
      list.push(r);
    }
    routesByFile = next;
  };

  const buildOpenDocsMap = (): Map<string, vscode.TextDocument> => {
    const map = new Map<string, vscode.TextDocument>();
    for (const doc of vscode.workspace.textDocuments) {
      if (!doc.isClosed && doc.uri.scheme === "file") map.set(doc.uri.fsPath, doc);
    }
    return map;
  };

  const makeReader =
    (openDocs: Map<string, vscode.TextDocument>) =>
    async (file: string, cachedVersion?: string): Promise<{ version: string; text?: string }> => {
      const doc = openDocs.get(file);
      if (doc && !doc.isClosed) {
        const version = `doc:${doc.version}`;
        if (version === cachedVersion) return { version };
        const text = doc.getText();
        if (Buffer.byteLength(text, "utf8") > MAX_ROUTE_FILE_BYTES) throw new Error("File too large");
        return { version, text };
      }
      const uri = vscode.Uri.file(file);
      const stat = await vscode.workspace.fs.stat(uri);
      if (stat.size > MAX_ROUTE_FILE_BYTES) throw new Error("File too large");
      const version = `disk:${stat.mtime}:${stat.size}`;
      if (version === cachedVersion) return { version };
      return {
        version,
        text: Buffer.from(await vscode.workspace.fs.readFile(uri)).toString("utf8"),
      };
    };

  const ensureFsWatcherStarted = (): void => {
    if (fsWatcherInitialized) return;
    fsWatcherInitialized = true;
    const watcher = vscode.workspace.createFileSystemWatcher(ROUTE_FILE_GLOB);
    context.subscriptions.push(
      watcher,
      watcher.onDidCreate((uri) => markFileChanged(uri, true)),
      watcher.onDidChange((uri) => markFileChanged(uri, false)),
      watcher.onDidDelete((uri) => markFileChanged(uri, true)),
    );
  };

  const runScan = async (forceFull = false): Promise<void> => {
    if (!vscode.workspace.isTrusted || !vscode.workspace.workspaceFolders?.length) return;
    ensureFsWatcherStarted();
    scanCts?.cancel();
    scanCts?.dispose();
    const current = new vscode.CancellationTokenSource();
    scanCts = current;

    const pending = [...dirtyFiles.values()];
    const incremental = !forceFull && !needsFullScan && hasWorkspaceScan && pending.length > 0;
    dirtyFiles.clear();
    needsFullScan = false;
    if (forceFull) index.clear();

    const maxFiles = Math.max(
      1,
      vscode.workspace.getConfiguration("starttool.routeSearch").get<number>("maxFiles", 20000),
    );
    const openDocs = buildOpenDocsMap();
    const readFile = makeReader(openDocs);
    // jar 依赖中的常量由外部提供者兜底，未启用时保持原有行为
    const external = createRouteExternalConstantsProvider(context);

    const task = (async () => {
      try {
        const result = incremental
          ? await index.refreshFiles(pending, readFile, current.token, external)
          : await index.scan(
              {
                listFiles: async (limit, token) => {
                  const files: RouteFile[] = [];
                  for (const folder of vscode.workspace.workspaceFolders ?? []) {
                    const excludes = [...ROUTE_EXCLUDE_GLOBS];
                    for (const section of ["files", "search"]) {
                      const settings = vscode.workspace
                        .getConfiguration(section, folder.uri)
                        .get<Record<string, unknown>>("exclude", {});
                      excludes.push(...Object.keys(settings).filter((k) => settings[k] === true));
                    }
                    const uris = await vscode.workspace.findFiles(
                      new vscode.RelativePattern(folder, ROUTE_FILE_GLOB),
                      combineRouteExcludes(excludes),
                      limit - files.length,
                      current.token,
                    );
                    files.push(
                      ...uris.map((u) => ({ file: u.fsPath, root: folder.uri.toString() })),
                    );
                    if (files.length >= limit || token.isCancellationRequested) break;
                  }
                  return files;
                },
                readFile,
              },
              current.token,
              maxFiles,
              external,
            );
        if (current.token.isCancellationRequested) return;
        hasWorkspaceScan = true;
        rebuildRoutesByFile(result.routes);
        lensesChanged.fire();
      } catch (err) {
        if (err instanceof RouteScanCancelled || current.token.isCancellationRequested) return;
      } finally {
        if (scanCts === current) scanningPromise = undefined;
      }
    })();

    scanningPromise = task;
    return task;
  };

  const scheduleRefresh = (full = false): void => {
    if (!hasWorkspaceScan && !scanningPromise) return;
    if (full) needsFullScan = true;
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      void runScan(false);
    }, 300);
  };

  const markFileChanged = (uri: vscode.Uri, structural = false): void => {
    if (uri.scheme !== "file" || !ROUTE_SOURCE_EXT_RE.test(uri.fsPath)) return;
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (!folder || isExcludedRelativePath(folder.uri.fsPath, uri.fsPath)) return;
    singleFileCache.delete(uri.fsPath);
    singleFileExternal.delete(uri.fsPath);
    if (!hasWorkspaceScan && !scanningPromise) return;
    const known = index.hasFile(uri.fsPath);
    index.invalidate(uri.fsPath);
    if (structural || !known) {
      scheduleRefresh(true);
    } else {
      dirtyFiles.set(uri.fsPath, { file: uri.fsPath, root: folder.uri.toString() });
      scheduleRefresh(false);
    }
  };

  const startListeners = (): void => {
    if (listenersInitialized) return;
    listenersInitialized = true;
    context.subscriptions.push(
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (!event.contentChanges.length) return;
        markFileChanged(event.document.uri, false);
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        singleFileCache.delete(doc.uri.fsPath);
        singleFileExternal.delete(doc.uri.fsPath);
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        hasWorkspaceScan = false;
        routesByFile.clear();
        singleFileCache.clear();
        singleFileExternal.clear();
        index.clear();
        // 工作区变化后 pom 依赖可能不同，重新读取声明的版本
        resetRouteExternalConstants();
        lensesChanged.fire();
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration("starttool.routeSearch.jarConstants")) {
          // jar 常量配置变化：清空扫描缓存并重新索引
          resetRouteExternalConstants();
          singleFileExternal.clear();
          singleFileCache.clear();
          scheduleRefresh(true);
          return;
        }
        if (
          e.affectsConfiguration("starttool.routeCodeLens") ||
          e.affectsConfiguration("starttool.routeSearch") ||
          e.affectsConfiguration("search.exclude") ||
          e.affectsConfiguration("files.exclude")
        ) {
          if (
            e.affectsConfiguration("starttool.routeSearch") ||
            e.affectsConfiguration("search.exclude") ||
            e.affectsConfiguration("files.exclude")
          ) {
            scheduleRefresh(true);
          } else {
            lensesChanged.fire();
          }
        }
      }),
    );
  };

  /**
   * 常量定义在 jar 依赖中时，单文件解析拿不到值：异步扫描本机仓库补齐后刷新 CodeLens。
   * 每个文件只尝试一次，避免常量确实不存在时反复扫描仓库。
   */
  const scheduleExternalResolution = (fsPath: string, analysis: FileRouteAnalysis): void => {
    if (singleFileExternal.has(fsPath) || externalPending.has(fsPath)) return;
    const provider = createRouteExternalConstantsProvider(context);
    if (!provider) return;
    externalPending.add(fsPath);
    void (async () => {
      try {
        // 只提交本文件尚未解析的常量引用，解析器内部带缓存
        const resolved = await provider.resolve(collectConstantReferences([analysis]));
        singleFileExternal.set(fsPath, resolved ?? {});
      } catch {
        singleFileExternal.set(fsPath, {});
      } finally {
        externalPending.delete(fsPath);
        singleFileCache.delete(fsPath);
        lensesChanged.fire();
      }
    })();
  };

  /** 单文件快速解析：先给出本文件结果，jar 常量与跨文件前缀随后异步补齐。 */
  const resolveSingleFileRoutes = (document: vscode.TextDocument): RouteEntry[] => {
    const fsPath = document.uri.fsPath;
    let cached = singleFileCache.get(fsPath);
    if (!cached || cached.version !== document.version) {
      const text = document.getText();
      if (Buffer.byteLength(text, "utf8") > MAX_ROUTE_FILE_BYTES) return [];
      const analysis = parseFileRoutes(fsPath, text);
      const externalConstants = singleFileExternal.get(fsPath);
      const resolved =
        analysis.routes.length > 0
          ? resolveWorkspaceRoutes([analysis], externalConstants)
          : [];
      cached = {
        version: document.version,
        rawCount: analysis.routes.length,
        routes: resolved,
      };
      singleFileCache.set(fsPath, cached);
      if (resolved.some((route) => route.partial)) {
        // 仍有占位符时尝试到 jar 依赖里找常量
        scheduleExternalResolution(fsPath, analysis);
      }
    }
    return cached.routes;
  };

  const resolveRoutesForDoc = (document: vscode.TextDocument): RouteEntry[] => {
    const fsPath = document.uri.fsPath;
    if (hasWorkspaceScan && !dirtyFiles.has(fsPath)) {
      return routesByFile.get(fsPath) ?? [];
    }
    return resolveSingleFileRoutes(document);
  };

  context.subscriptions.push(
    lensesChanged,
    {
      dispose: () => {
        if (refreshTimer) clearTimeout(refreshTimer);
        scanCts?.cancel();
        scanCts?.dispose();
        index.clear();
        routesByFile.clear();
        singleFileCache.clear();
        singleFileExternal.clear();
      },
    },
    vscode.commands.registerCommand(
      "starttool.copyRoute",
      async (arg?: string | RouteLensGroup) => {
        let textToCopy: string | undefined;
        if (typeof arg === "string") {
          textToCopy = arg;
        } else if (arg && typeof arg === "object") {
          if (arg.directCopyText) {
            textToCopy = arg.directCopyText;
          } else if (Array.isArray(arg.choices) && arg.choices.length > 0) {
            const picked = await vscode.window.showQuickPick(
              arg.choices.map((c) => ({
                label: `$(copy) ${c.label}`,
                description: c.detail,
                copyText: c.copyText,
              })),
              {
                title: "IDEA 复制接口路由",
                placeHolder: "选择要复制的完整接口路由",
              },
            );
            textToCopy = picked?.copyText;
          }
        } else {
          // Invoked from Command Palette / keybinding without args: resolve active editor's routes
          const editor = vscode.window.activeTextEditor;
          if (!editor || editor.document.uri.scheme !== "file") {
            void vscode.window.showInformationMessage("请先在编辑器中打开包含接口路由的代码文件");
            return;
          }
          if (!hasWorkspaceScan && vscode.workspace.isTrusted && vscode.workspace.workspaceFolders?.length) {
            await runScan(false);
          }
          const routes = resolveRoutesForDoc(editor.document);
          if (routes.length === 0) {
            void vscode.window.showInformationMessage("当前文件未识别到可复制的接口路由");
            return;
          }
          const cfg = getRouteCodeLensConfig();
          const groups = buildRouteLensGroups(routes, cfg.copyFormat);
          const cursorLine = editor.selection.active.line;
          const onCursor = groups.filter((g) => g.line === cursorLine);
          if (onCursor.length === 1 && onCursor[0].directCopyText) {
            textToCopy = onCursor[0].directCopyText;
          } else {
            const allChoices = groups.flatMap((g) =>
              g.choices.map((c) => ({
                label: `$(copy) ${c.label}`,
                description: `第 ${g.line + 1} 行 · ${c.detail}`,
                copyText: c.copyText,
              })),
            );
            if (allChoices.length === 1) {
              textToCopy = allChoices[0].copyText;
            } else {
              const picked = await vscode.window.showQuickPick(allChoices, {
                title: "IDEA 复制当前文件接口路由",
                placeHolder: `选择要复制的完整接口路由（共 ${allChoices.length} 个）`,
              });
              textToCopy = picked?.copyText;
            }
          }
        }
        if (!textToCopy) return;
        try {
          await vscode.env.clipboard.writeText(textToCopy);
          const unresolvedRefs =
            arg && typeof arg === "object" && arg.unresolvedRefs?.length
              ? arg.unresolvedRefs
              : undefined;
          // 含未解析常量时提示占位符，避免把不完整路径当成可直接调用的接口
          vscode.window.setStatusBarMessage(
            unresolvedRefs
              ? `$(warning) 已复制（含未解析常量 ${unresolvedRefs.join("、")}，需手动替换）: ${textToCopy}`
              : `$(check) 已复制接口路由: ${textToCopy}`,
            unresolvedRefs ? 4000 : 2500,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          void vscode.window.showErrorMessage(`IDEA 路由复制失败: ${msg}`);
        }
      },
    ),
    vscode.languages.registerCodeLensProvider(ROUTE_CODE_LENS_SELECTOR, {
      onDidChangeCodeLenses: lensesChanged.event,
      provideCodeLenses(document): vscode.CodeLens[] {
        const cfg = getRouteCodeLensConfig();
        if (!cfg.enabled || document.uri.scheme !== "file") return [];
        if (document.lineCount > 25_000) return [];
        const fsPath = document.uri.fsPath;
        const folder = vscode.workspace.getWorkspaceFolder(document.uri);
        if (folder && isExcludedRelativePath(folder.uri.fsPath, fsPath)) return [];

        let fileRoutes: RouteEntry[];
        if (hasWorkspaceScan && !dirtyFiles.has(fsPath)) {
          fileRoutes = routesByFile.get(fsPath) ?? [];
        } else {
          // Fast single-file parse so lenses appear immediately without blocking on full scan
          fileRoutes = resolveSingleFileRoutes(document);

          // Trigger a lazy workspace scan ONLY when an open file actually contains route declarations,
          // so cross-file prefixes (context-path, Go groups, FastAPI include_router, Express mounts, etc.) resolve accurately.
          if (
            (singleFileCache.get(fsPath)?.rawCount ?? 0) > 0 &&
            !hasWorkspaceScan &&
            !scanningPromise &&
            vscode.workspace.isTrusted &&
            vscode.workspace.workspaceFolders?.length
          ) {
            void runScan(false);
          }
        }

        if (fileRoutes.length === 0) return [];

        const groups = buildRouteLensGroups(fileRoutes, cfg.copyFormat);
        const lenses: vscode.CodeLens[] = [];
        for (const group of groups) {
          if (group.line < 0 || group.line >= document.lineCount) continue;
          const range = new vscode.Range(group.line, 0, group.line, 0);
          lenses.push(
            new vscode.CodeLens(range, {
              title: group.title,
              tooltip: group.tooltip,
              command: "starttool.copyRoute",
              arguments: [group],
            }),
          );
        }
        return lenses;
      },
    }),
  );

  if (vscode.workspace.isTrusted) {
    startListeners();
  } else {
    context.subscriptions.push(
      vscode.workspace.onDidGrantWorkspaceTrust(() => {
        startListeners();
      }),
    );
  }
}
