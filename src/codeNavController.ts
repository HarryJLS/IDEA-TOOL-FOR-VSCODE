import * as vscode from "vscode";
import path from "node:path";
import {
  CODE_NAV_EXCLUDED_DIRECTORIES,
  CODE_NAV_FILE_GLOB,
  CodeNavIndex,
  NavGroup,
  NavIconKind,
  NavIndexFile,
  NavIndexSource,
  NavScanToken,
  NavTarget,
} from "./codeNavIndex";
import { detectNavLanguage, MAX_NAV_FILE_BYTES } from "./codeNavParsers";
import { combineRouteExcludes } from "./routeIndex";
import { isPathWithin } from "./model";

const NAV_ICON_FILES: Record<NavIconKind, string> = {
  implemented: "media/nav-implemented.svg",
  implementing: "media/nav-implementing.svg",
  overridden: "media/nav-overridden.svg",
  overriding: "media/nav-overriding.svg",
  "mybatis-xml": "media/nav-mybatis-xml.svg",
  "mybatis-java": "media/nav-mybatis-java.svg",
  "event-pub": "media/nav-event-pub.svg",
  "event-sub": "media/nav-event-sub.svg",
};

const NAV_CODICONS: Record<NavIconKind, string> = {
  implemented: "$(symbol-interface)",
  implementing: "$(arrow-up)",
  overridden: "$(arrow-down)",
  overriding: "$(arrow-up)",
  "mybatis-xml": "$(database)",
  "mybatis-java": "$(file-code)",
  "event-pub": "$(zap)",
  "event-sub": "$(broadcast)",
};

const SUPPORTED_DOC_SELECTOR: vscode.DocumentSelector = [
  { scheme: "file", language: "java" },
  { scheme: "file", language: "xml" },
  { scheme: "file", language: "kotlin" },
  { scheme: "file", language: "typescript" },
  { scheme: "file", language: "typescriptreact" },
  { scheme: "file", language: "rust" },
];

const DEFINITION_DOC_SELECTOR: vscode.DocumentSelector = [
  { scheme: "file", language: "xml" },
  { scheme: "file", language: "java" },
];

interface NavJumpPayload {
  targets?: NavTarget[];
  /** Compact reference to resolve full target list live from index (avoids oversized Markdown command URIs). */
  sourceFile?: string;
  line?: number;
  kind?: NavIconKind;
  title?: string;
}

interface LineContextArg {
  lineNumber?: number;
  uri?: vscode.Uri;
}

/** Check excluded segments only relative to the workspace root so paths like `/Users/me/build/app` are never excluded. */
function isExcludedRelativePath(rootPath: string, filePath: string): boolean {
  const rel = path.relative(rootPath, filePath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  const parts = rel.split(/[\\/]+/);
  for (const part of parts) {
    if (CODE_NAV_EXCLUDED_DIRECTORIES.has(part)) return true;
  }
  return false;
}

function getWorkspaceRootFor(filePath: string): string | undefined {
  const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath));
  if (folder) return folder.uri.fsPath;
  const folders = vscode.workspace.workspaceFolders;
  if (!folders) return undefined;
  for (const f of folders) {
    if (isPathWithin(filePath, f.uri.fsPath)) return f.uri.fsPath;
  }
  return undefined;
}

function isTargetAllowed(targetFile: string): boolean {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders?.length) return false;
  return folders.some((f) => isPathWithin(targetFile, f.uri.fsPath));
}

function toVscodeRange(span: { line: number; startCol: number; endCol: number }): vscode.Range {
  return new vscode.Range(
    new vscode.Position(span.line, span.startCol),
    new vscode.Position(span.line, Math.max(span.startCol, span.endCol)),
  );
}

function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!|]/g, "\\$&");
}

function commandUriFor(payload: NavJumpPayload): string {
  const encoded = encodeURIComponent(JSON.stringify([payload]));
  return `command:starttool.navJump?${encoded}`;
}

function formatRelLocation(target: NavTarget): string {
  const rel = vscode.workspace.asRelativePath(vscode.Uri.file(target.file), false);
  return `${rel}:${target.span.line + 1}`;
}

function buildHoverMarkdown(
  sourceFile: string,
  line: number,
  groups: readonly NavGroup[],
): vscode.MarkdownString {
  const md = new vscode.MarkdownString(undefined, true);
  md.isTrusted = { enabledCommands: ["starttool.navJump"] };
  md.supportThemeIcons = true;

  const sections: string[] = [];
  for (const group of groups) {
    const icon = NAV_CODICONS[group.kind];
    const lines: string[] = [`**${icon} ${escapeMarkdown(group.title)}**`];
    const shown = group.targets.slice(0, 12);
    for (const target of shown) {
      const link = commandUriFor({ targets: [target], title: group.title });
      const loc = formatRelLocation(target);
      lines.push(`- [${escapeMarkdown(target.label)}](${link}) \`${escapeMarkdown(loc)}\``);
    }
    if (group.targets.length > shown.length) {
      const allLink = commandUriFor({
        sourceFile,
        line,
        kind: group.kind,
        title: group.title,
      });
      lines.push(`- [查看全部 ${group.targets.length} 项…](${allLink})`);
    }
    sections.push(lines.join("\n"));
  }

  md.appendMarkdown(sections.join("\n\n---\n\n"));
  return md;
}

async function openTarget(target: NavTarget): Promise<void> {
  if (!isTargetAllowed(target.file)) return;
  const uri = vscode.Uri.file(target.file);
  const doc = await vscode.workspace.openTextDocument(uri);
  const editor = await vscode.window.showTextDocument(doc, { preview: false });
  const safeLine = Math.min(Math.max(0, target.span.line), Math.max(0, doc.lineCount - 1));
  const range = new vscode.Range(
    new vscode.Position(safeLine, Math.max(0, target.span.startCol)),
    new vscode.Position(safeLine, Math.max(0, target.span.endCol)),
  );
  editor.selection = new vscode.Selection(range.start, range.start);
  editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
}

async function jumpToTargets(targets: readonly NavTarget[], title?: string): Promise<void> {
  const allowed = targets.filter((t) => isTargetAllowed(t.file));
  if (allowed.length === 0) return;
  if (allowed.length === 1) {
    await openTarget(allowed[0]);
    return;
  }

  interface TargetItem extends vscode.QuickPickItem {
    target: NavTarget;
  }
  const items: TargetItem[] = allowed.map((target) => ({
    label: `${NAV_CODICONS[target.category]} ${target.label}`,
    description: target.detail,
    detail: formatRelLocation(target),
    target,
  }));
  const picked = await vscode.window.showQuickPick(items, {
    title: title ? `IDEA 导航 · ${title}` : "IDEA 跳转到关联目标",
    placeHolder: `选择目标位置（共 ${allowed.length} 处）`,
    matchOnDescription: true,
    matchOnDetail: true,
  });
  if (picked) {
    await openTarget(picked.target);
  }
}

function buildExcludeGlobForFolder(folder: vscode.WorkspaceFolder): string {
  const patterns: string[] = [...CODE_NAV_EXCLUDED_DIRECTORIES].map((d) => `**/${d}/**`);
  for (const section of ["files", "search"]) {
    const settings =
      vscode.workspace.getConfiguration(section, folder.uri).get<Record<string, unknown>>("exclude") || {};
    for (const [pattern, enabled] of Object.entries(settings)) {
      if (enabled === true && pattern.trim()) patterns.push(pattern);
    }
  }
  try {
    return combineRouteExcludes(patterns);
  } catch {
    return `{${[...CODE_NAV_EXCLUDED_DIRECTORIES].map((d) => `**/${d}/**`).join(",")}}`;
  }
}

function getNavConfig(): { gutterIcons: boolean; inlayHints: boolean; codeLens: boolean } {
  const cfg = vscode.workspace.getConfiguration("starttool");
  return {
    gutterIcons: cfg.get<boolean>("navigationGutterIcons", true),
    inlayHints: cfg.get<boolean>("navigationInlayHints", true),
    codeLens: cfg.get<boolean>("navigationCodeLens", false),
  };
}

export function registerCodeNav(context: vscode.ExtensionContext): void {
  const index = new CodeNavIndex();
  const inlayChanged = new vscode.EventEmitter<void>();
  const codeLensChanged = new vscode.EventEmitter<void>();

  const decorationTypes = {} as Record<NavIconKind, vscode.TextEditorDecorationType>;
  for (const [kind, relPath] of Object.entries(NAV_ICON_FILES) as Array<[NavIconKind, string]>) {
    decorationTypes[kind] = vscode.window.createTextEditorDecorationType({
      gutterIconPath: context.asAbsolutePath(relPath),
      gutterIconSize: "contain",
    });
    context.subscriptions.push(decorationTypes[kind]);
  }

  let initialized = false;
  let fsWatcherStarted = false;
  let scanningPromise: Promise<void> | undefined;
  let scanCts: vscode.CancellationTokenSource | undefined;
  let hasScannedWorkspace = false;
  let editTimer: ReturnType<typeof setTimeout> | undefined;
  let fsTimer: ReturnType<typeof setTimeout> | undefined;
  const pendingFsChanges = new Map<string, "upsert" | "delete">();
  const pendingEditDocs = new Map<string, vscode.TextDocument>();

  const buildOpenDocsMap = (): Map<string, vscode.TextDocument> => {
    const map = new Map<string, vscode.TextDocument>();
    for (const doc of vscode.workspace.textDocuments) {
      if (!doc.isClosed && doc.uri.scheme === "file") map.set(doc.uri.fsPath, doc);
    }
    return map;
  };

  const readFileFromDiskOrEditor = async (
    file: string,
    openDocs: Map<string, vscode.TextDocument>,
    cachedVersion?: string,
  ): Promise<{ version: string; text?: string }> => {
    const openDoc = openDocs.get(file);
    if (openDoc && !openDoc.isClosed) {
      const version = `doc:${openDoc.version}`;
      if (version === cachedVersion) return { version };
      const text = openDoc.getText();
      if (Buffer.byteLength(text, "utf8") > MAX_NAV_FILE_BYTES) throw new Error("File too large");
      return { version, text };
    }
    const uri = vscode.Uri.file(file);
    const stat = await vscode.workspace.fs.stat(uri);
    if (stat.size > MAX_NAV_FILE_BYTES) throw new Error("File too large");
    const version = `disk:${stat.mtime}:${stat.size}`;
    if (version === cachedVersion) return { version };
    const raw = await vscode.workspace.fs.readFile(uri);
    return { version, text: Buffer.from(raw).toString("utf8") };
  };

  const applyDecorationsToEditor = (editor: vscode.TextEditor): void => {
    if (editor.document.uri.scheme !== "file") return;
    const cfg = getNavConfig();
    if (
      !cfg.gutterIcons ||
      editor.document.lineCount > 25_000 ||
      detectNavLanguage(editor.document.uri.fsPath) === "other"
    ) {
      for (const dt of Object.values(decorationTypes)) editor.setDecorations(dt, []);
      return;
    }

    const fsPath = editor.document.uri.fsPath;
    const markers = index.resolveFileMarkers(fsPath);
    const buckets: Record<NavIconKind, vscode.DecorationOptions[]> = {
      implemented: [],
      implementing: [],
      overridden: [],
      overriding: [],
      "mybatis-xml": [],
      "mybatis-java": [],
      "event-pub": [],
      "event-sub": [],
    };

    const maxLine = editor.document.lineCount - 1;
    for (const marker of markers) {
      if (marker.line < 0 || marker.line > maxLine) continue;
      const range = toVscodeRange(marker.anchorSpan);
      const hoverMessage = buildHoverMarkdown(fsPath, marker.line, marker.groups);
      buckets[marker.primaryKind].push({ range, hoverMessage });
    }

    for (const kind of Object.keys(buckets) as NavIconKind[]) {
      editor.setDecorations(decorationTypes[kind], buckets[kind]);
    }
  };

  const refreshAllVisibleEditors = (): void => {
    for (const editor of vscode.window.visibleTextEditors) {
      applyDecorationsToEditor(editor);
    }
    inlayChanged.fire();
    codeLensChanged.fire();
  };

  const flushPendingFsChanges = async (): Promise<void> => {
    if (pendingFsChanges.size === 0) return;
    const batch = [...pendingFsChanges.entries()];
    pendingFsChanges.clear();
    const openDocs = buildOpenDocsMap();
    let updated = false;
    for (const [file, op] of batch) {
      if (op === "delete") {
        index.removeFile(file);
        updated = true;
        continue;
      }
      const root = getWorkspaceRootFor(file);
      if (!root) continue;
      try {
        const snap = await readFileFromDiskOrEditor(file, openDocs);
        if (snap.text !== undefined) {
          index.upsertFile(file, root, snap.version, snap.text);
          updated = true;
        }
      } catch {
        index.removeFile(file);
        updated = true;
      }
    }
    if (updated) refreshAllVisibleEditors();
  };

  const ensureFsWatcherStarted = (): void => {
    if (fsWatcherStarted) return;
    fsWatcherStarted = true;
    const watcher = vscode.workspace.createFileSystemWatcher(CODE_NAV_FILE_GLOB);
    const queueFs = (uri: vscode.Uri, op: "upsert" | "delete") => {
      if (uri.scheme !== "file" || !hasScannedWorkspace) return;
      const root = getWorkspaceRootFor(uri.fsPath);
      if (!root || isExcludedRelativePath(root, uri.fsPath)) return;
      pendingFsChanges.set(uri.fsPath, op);
      if (fsTimer) clearTimeout(fsTimer);
      fsTimer = setTimeout(() => void flushPendingFsChanges(), 350);
    };
    context.subscriptions.push(
      watcher,
      watcher.onDidCreate((uri) => queueFs(uri, "upsert")),
      watcher.onDidChange((uri) => queueFs(uri, "upsert")),
      watcher.onDidDelete((uri) => queueFs(uri, "delete")),
    );
  };

  const ensureWorkspaceScanned = async (): Promise<void> => {
    if (!vscode.workspace.isTrusted || !vscode.workspace.workspaceFolders?.length) return;
    if (hasScannedWorkspace) return;
    if (scanningPromise) return scanningPromise;

    ensureFsWatcherStarted();
    scanCts?.cancel();
    scanCts?.dispose();
    const current = new vscode.CancellationTokenSource();
    scanCts = current;
    const token = current.token;
    const openDocs = buildOpenDocsMap();

    const source: NavIndexSource = {
      async listFiles(limit: number, t: NavScanToken): Promise<NavIndexFile[]> {
        if (t.isCancellationRequested) return [];
        const files: NavIndexFile[] = [];
        for (const folder of vscode.workspace.workspaceFolders ?? []) {
          const exclude = buildExcludeGlobForFolder(folder);
          const uris = await vscode.workspace.findFiles(
            new vscode.RelativePattern(folder, CODE_NAV_FILE_GLOB),
            exclude,
            limit - files.length,
            token,
          );
          for (const uri of uris) {
            if (uri.scheme !== "file") continue;
            if (isExcludedRelativePath(folder.uri.fsPath, uri.fsPath)) continue;
            files.push({ file: uri.fsPath, root: folder.uri.fsPath });
          }
          if (files.length >= limit || t.isCancellationRequested) break;
        }
        return files;
      },
      readFile: (file, cachedVersion) => readFileFromDiskOrEditor(file, openDocs, cachedVersion),
    };

    scanningPromise = (async () => {
      try {
        await index.scan(source, token);
        if (!token.isCancellationRequested) {
          hasScannedWorkspace = true;
          refreshAllVisibleEditors();
        }
      } finally {
        if (scanCts === current) scanningPromise = undefined;
      }
    })();

    return scanningPromise;
  };

  const maybeTriggerInitialScanForEditors = (editors: readonly vscode.TextEditor[]): void => {
    if (!vscode.workspace.isTrusted || !vscode.workspace.workspaceFolders?.length) return;
    const hasRelevant = editors.some(
      (ed) => ed.document.uri.scheme === "file" && detectNavLanguage(ed.document.uri.fsPath) !== "other",
    );
    if (!hasRelevant) return;
    if (!hasScannedWorkspace) {
      void ensureWorkspaceScanned();
    } else {
      for (const ed of editors) applyDecorationsToEditor(ed);
    }
  };

  const flushPendingEdits = (): void => {
    if (pendingEditDocs.size === 0) return;
    const docs = [...pendingEditDocs.values()];
    pendingEditDocs.clear();
    let updated = false;
    for (const doc of docs) {
      if (doc.isClosed || doc.uri.scheme !== "file") continue;
      const root = getWorkspaceRootFor(doc.uri.fsPath);
      if (!root || isExcludedRelativePath(root, doc.uri.fsPath)) continue;
      const text = doc.getText();
      if (Buffer.byteLength(text, "utf8") > MAX_NAV_FILE_BYTES) continue;
      index.upsertFile(doc.uri.fsPath, root, `doc:${doc.version}`, text);
      updated = true;
    }
    if (updated) refreshAllVisibleEditors();
  };

  const startListeners = (): void => {
    if (initialized) return;
    initialized = true;

    context.subscriptions.push(
      vscode.workspace.onDidChangeTextDocument((e) => {
        const doc = e.document;
        if (doc.uri.scheme !== "file" || detectNavLanguage(doc.uri.fsPath) === "other") return;
        if (!hasScannedWorkspace) return;
        pendingEditDocs.set(doc.uri.fsPath, doc);
        if (editTimer) clearTimeout(editTimer);
        editTimer = setTimeout(flushPendingEdits, 280);
      }),
      vscode.window.onDidChangeVisibleTextEditors((editors) => {
        maybeTriggerInitialScanForEditors(editors);
      }),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        if (editor) maybeTriggerInitialScanForEditors([editor]);
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (
          e.affectsConfiguration("starttool.navigationGutterIcons") ||
          e.affectsConfiguration("starttool.navigationInlayHints") ||
          e.affectsConfiguration("starttool.navigationCodeLens")
        ) {
          refreshAllVisibleEditors();
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        hasScannedWorkspace = false;
        index.clear();
        maybeTriggerInitialScanForEditors(vscode.window.visibleTextEditors);
      }),
    );

    maybeTriggerInitialScanForEditors(vscode.window.visibleTextEditors);
  };

  context.subscriptions.push(
    inlayChanged,
    codeLensChanged,
    {
      dispose: () => {
        if (editTimer) clearTimeout(editTimer);
        if (fsTimer) clearTimeout(fsTimer);
        scanCts?.cancel();
        scanCts?.dispose();
        index.clear();
      },
    },
    vscode.commands.registerCommand("starttool.navJump", async (payload?: NavJumpPayload) => {
      if (!payload) return;
      if (Array.isArray(payload.targets) && payload.targets.length > 0) {
        await jumpToTargets(payload.targets, payload.title);
        return;
      }
      if (payload.sourceFile && typeof payload.line === "number") {
        await ensureWorkspaceScanned();
        flushPendingEdits();
        const onLine = index
          .resolveFileMarkers(payload.sourceFile)
          .find((m) => m.line === payload.line);
        if (!onLine) return;
        const matchedGroups = payload.kind
          ? onLine.groups.filter((g) => g.kind === payload.kind)
          : onLine.groups;
        const targets = matchedGroups.flatMap((g) => g.targets);
        await jumpToTargets(targets, payload.title);
      }
    }),
    vscode.commands.registerCommand("starttool.navigateRelated", async (ctxArg?: LineContextArg) => {
      if (!vscode.workspace.isTrusted) {
        void vscode.window.showWarningMessage("请先信任工作区，再使用代码关联跳转");
        return;
      }
      const editor = vscode.window.activeTextEditor;
      const targetUri = ctxArg?.uri ?? editor?.document.uri;
      if (!targetUri || targetUri.scheme !== "file") {
        void vscode.window.showInformationMessage("请先在编辑器中打开代码文件");
        return;
      }
      await ensureWorkspaceScanned();
      flushPendingEdits();

      const line =
        typeof ctxArg?.lineNumber === "number" && ctxArg.lineNumber >= 1
          ? ctxArg.lineNumber - 1
          : editor?.selection.active.line ?? 0;

      const markers = index.resolveFileMarkers(targetUri.fsPath);
      const onLine = markers.find((m) => m.line === line);
      if (!onLine) {
        void vscode.window.showInformationMessage("当前行没有可跳转的实现类、MyBatis/iBatis 或事件关联");
        return;
      }

      const allTargets = onLine.groups.flatMap((g) => g.targets);
      const title = onLine.groups.map((g) => g.title).join(" / ");
      await jumpToTargets(allTargets, title);
    }),

    // IDEA-style inline end-of-line Code Vision hints
    vscode.languages.registerInlayHintsProvider(SUPPORTED_DOC_SELECTOR, {
      onDidChangeInlayHints: inlayChanged.event,
      provideInlayHints(doc, range): vscode.InlayHint[] {
        if (!getNavConfig().inlayHints || !hasScannedWorkspace) return [];
        if (doc.lineCount > 25_000) return [];
        const fsPath = doc.uri.fsPath;
        const markers = index.resolveFileMarkers(fsPath);
        const hints: vscode.InlayHint[] = [];
        for (const marker of markers) {
          if (marker.line < range.start.line || marker.line > range.end.line) continue;
          if (marker.line >= doc.lineCount) continue;
          const lineEnd = doc.lineAt(marker.line).range.end;
          const parts: vscode.InlayHintLabelPart[] = [];
          for (let idx = 0; idx < marker.groups.length; idx++) {
            const g = marker.groups[idx];
            const part = new vscode.InlayHintLabelPart(idx === 0 ? g.shortLabel : ` · ${g.shortLabel}`);
            part.command = {
              title: g.title,
              command: "starttool.navJump",
              arguments: [
                {
                  sourceFile: fsPath,
                  line: marker.line,
                  kind: g.kind,
                  title: g.title,
                } satisfies NavJumpPayload,
              ],
            };
            part.tooltip = buildHoverMarkdown(fsPath, marker.line, [g]);
            parts.push(part);
          }
          const hint = new vscode.InlayHint(lineEnd, parts);
          hint.paddingLeft = true;
          hints.push(hint);
        }
        return hints;
      },
    }),

    // Optional single-click CodeLens above marked lines
    vscode.languages.registerCodeLensProvider(SUPPORTED_DOC_SELECTOR, {
      onDidChangeCodeLenses: codeLensChanged.event,
      provideCodeLenses(doc): vscode.CodeLens[] {
        if (!getNavConfig().codeLens || !hasScannedWorkspace) return [];
        if (doc.lineCount > 25_000) return [];
        const fsPath = doc.uri.fsPath;
        const markers = index.resolveFileMarkers(fsPath);
        const lenses: vscode.CodeLens[] = [];
        for (const marker of markers) {
          if (marker.line >= doc.lineCount) continue;
          const range = new vscode.Range(marker.line, 0, marker.line, 0);
          for (const g of marker.groups) {
            lenses.push(
              new vscode.CodeLens(range, {
                title: g.shortLabel,
                command: "starttool.navJump",
                arguments: [
                  {
                    sourceFile: fsPath,
                    line: marker.line,
                    kind: g.kind,
                    title: g.title,
                  } satisfies NavJumpPayload,
                ],
              }),
            );
          }
        }
        return lenses;
      },
    }),

    // Native Cmd/Ctrl+Click & F12 DefinitionProvider for XML (MyBatis/iBatis) and Java iBatis string calls
    vscode.languages.registerDefinitionProvider(DEFINITION_DOC_SELECTOR, {
      provideDefinition(doc, pos): vscode.Location[] {
        if (!hasScannedWorkspace) return [];
        const targets = index.resolveDefinitionAt(doc.uri.fsPath, pos.line, pos.character);
        return targets
          .filter((t) => isTargetAllowed(t.file))
          .map((t) => new vscode.Location(vscode.Uri.file(t.file), toVscodeRange(t.span)));
      },
    }),

    // Native Cmd+F12 / Ctrl+F12 ImplementationProvider (MyBatis/iBatis & Events only, zero LSP duplicates)
    vscode.languages.registerImplementationProvider(SUPPORTED_DOC_SELECTOR, {
      provideImplementation(doc, pos): vscode.Location[] {
        if (!hasScannedWorkspace) return [];
        const targets = index.resolveImplementationsAt(doc.uri.fsPath, pos.line, pos.character);
        return targets
          .filter((t) => isTargetAllowed(t.file))
          .map((t) => new vscode.Location(vscode.Uri.file(t.file), toVscodeRange(t.span)));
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
