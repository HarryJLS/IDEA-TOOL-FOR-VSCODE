import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import {
  BuildProject,
  discoverBuildProjects,
} from "./buildModel";

export class BuildView implements vscode.WebviewViewProvider, vscode.Disposable {
  private view?: vscode.WebviewView;
  private viewDisposables: vscode.Disposable[] = [];
  private projects: BuildProject[] = [];
  private loaded = false;
  private dirty = false;
  private scanGeneration = 0;
  private pendingScan?: Promise<BuildProject[]>;

  constructor(
    private context: vscode.ExtensionContext,
    private roots: string[],
    private getSkipTests: () => boolean,
    private getRunningCount: () => number,
    private handlers: {
      runTask: (projectId: string, taskId: string) => Promise<void>;
      compileProject: (projectId: string) => Promise<void>;
      syncProject: (projectId: string) => Promise<void>;
      compileAll: () => Promise<void>;
      syncAll: () => Promise<void>;
      runCustom: (projectId?: string) => Promise<void>;
      toggleSkipTests: () => Promise<void>;
      stopAll: () => void;
      openFile: (projectId: string) => Promise<void>;
    },
  ) {}

  getProjects(): BuildProject[] {
    return this.projects;
  }

  async ensureLoaded(): Promise<BuildProject[]> {
    if (this.pendingScan) return this.pendingScan;
    if (!this.loaded || this.dirty) return this.refresh();
    return this.projects;
  }

  /** Marks cached build projects stale; only rescans immediately if the view is currently visible. */
  invalidate(): void {
    this.dirty = true;
    if (this.view?.visible) {
      void this.refresh().catch(() => {});
    }
  }

  async refresh(): Promise<BuildProject[]> {
    const generation = ++this.scanGeneration;
    this.dirty = false;
    this.postLoading(true);
    const task = (async () => {
      try {
        const found = await discoverBuildProjects(this.roots);
        if (generation === this.scanGeneration) {
          this.projects = found;
          this.loaded = true;
        }
        return this.projects;
      } finally {
        if (generation === this.scanGeneration) {
          this.pendingScan = undefined;
          this.update();
        }
      }
    })();
    this.pendingScan = task;
    return task;
  }

  private clearViewDisposables(): void {
    for (const d of this.viewDisposables) d.dispose();
    this.viewDisposables = [];
  }

  private postLoading(loading: boolean): void {
    if (!this.view?.visible) return;
    void this.view.webview.postMessage({ type: "loading", loading });
  }

  update(): void {
    if (!this.view?.visible) return;
    void this.view.webview.postMessage({
      type: "state",
      loading: false,
      projects: this.projects,
      skipTests: this.getSkipTests(),
      runningCount: this.getRunningCount(),
    });
  }

  /** Lightweight status push when only runningCount or skipTests changes (avoids re-serializing the full project tree). */
  updateStatus(): void {
    if (!this.view?.visible) return;
    void this.view.webview.postMessage({
      type: "status",
      skipTests: this.getSkipTests(),
      runningCount: this.getRunningCount(),
    });
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.clearViewDisposables();
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "media")],
    };
    const nonce = randomBytes(16).toString("hex");
    const script = view.webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "media", "build.js"),
    );

    view.webview.html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<style nonce="${nonce}">
* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; padding: 0; }
body {
  display: flex;
  flex-direction: column;
  font-family: var(--vscode-font-family);
  font-size: var(--vscode-font-size, 13px);
  color: var(--vscode-foreground);
  background: var(--vscode-sideBar-background);
  overflow: hidden;
  user-select: none;
}

/* --- Top IDEA-style Build Toolbar --- */
.toolbar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 5px 8px;
  border-bottom: 1px solid var(--vscode-panel-border);
  background: var(--vscode-sideBarSectionHeader-background, var(--vscode-sideBar-background));
}
.tbtn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--vscode-icon-foreground, var(--vscode-foreground));
  cursor: pointer;
  padding: 0;
  flex: none;
}
.tbtn:hover:not(:disabled) { background: var(--vscode-toolbar-hoverBackground); }
.tbtn:disabled { opacity: 0.35; cursor: default; }
.tbtn.active {
  background: var(--vscode-button-background);
  color: var(--vscode-button-foreground);
}
.tbtn.green { color: #59a869; }
.tbtn.blue { color: #569cd6; }
.tbtn.red { color: #e05252; }
.tbtn svg { width: 15px; height: 15px; }
.tsep {
  width: 1px;
  height: 15px;
  margin: 0 3px;
  background: var(--vscode-panel-border);
  flex: none;
}
.tsp { flex: 1; }

/* --- Filter & Language Tabs --- */
.filter-bar {
  flex: none;
  padding: 6px 8px 4px;
  display: flex;
  flex-direction: column;
  gap: 5px;
  border-bottom: 1px solid var(--vscode-panel-border);
}
.search-input {
  width: 100%;
  padding: 4px 8px;
  border-radius: 4px;
  border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
  background: var(--vscode-input-background);
  color: var(--vscode-input-foreground);
  font: inherit;
  font-size: 12px;
}
.search-input:focus { outline: 1px solid var(--vscode-focusBorder); }
.lang-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.lang-tab {
  border: 1px solid transparent;
  border-radius: 10px;
  padding: 1px 8px;
  font-size: 11px;
  background: var(--vscode-editor-background);
  color: var(--vscode-descriptionForeground);
  cursor: pointer;
}
.lang-tab:hover { color: var(--vscode-foreground); border-color: var(--vscode-panel-border); }
.lang-tab.active {
  background: var(--vscode-badge-background);
  color: var(--vscode-badge-foreground);
  font-weight: 600;
}

/* --- Tree Scroll Area --- */
.content {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 4px 0 12px;
}
.status-bar {
  flex: none;
  padding: 4px 10px;
  font-size: 11px;
  color: var(--vscode-descriptionForeground);
  border-top: 1px solid var(--vscode-panel-border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.error-box {
  margin: 6px 8px;
  padding: 6px 8px;
  border-radius: 4px;
  font-size: 11.5px;
  color: var(--vscode-errorForeground);
  background: var(--vscode-inputValidation-errorBackground, rgba(224,82,82,0.12));
  border: 1px solid var(--vscode-inputValidation-errorBorder, #e05252);
  white-space: pre-wrap;
}
.hidden { display: none !important; }
.empty {
  padding: 20px 14px;
  font-size: 12px;
  color: var(--vscode-descriptionForeground);
  line-height: 1.6;
  text-align: center;
}

/* --- Language-Specific Project Blocks --- */
.proj {
  margin: 2px 0;
}
.proj-head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 8px 5px 6px;
  cursor: pointer;
  border-left: 2px solid transparent;
}
.proj-head:hover { background: var(--vscode-list-hoverBackground); }
.proj.k-maven .proj-head { border-left-color: #4a88d8; }
.proj.k-gradle .proj-head { border-left-color: #4ea64e; }
.proj.k-go .proj-head { border-left-color: #00add8; }
.proj.k-rust .proj-head { border-left-color: #ce422b; }
.proj.k-npm .proj-head { border-left-color: #cb3837; }
.proj.k-python .proj-head { border-left-color: #3776ab; }
.proj.k-dotnet .proj-head { border-left-color: #512bd4; }

.chev {
  width: 14px;
  text-align: center;
  font-size: 11px;
  color: var(--vscode-descriptionForeground);
  flex: none;
}
.lang-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 4px;
  border-radius: 4px;
  font-size: 10.5px;
  font-weight: 700;
  flex: none;
  letter-spacing: -0.02em;
}
/* Maven italic blue 'm' exactly like IDEA */
.lm-maven {
  background: transparent;
  color: #4b9ce2;
  font-family: Georgia, serif;
  font-style: italic;
  font-size: 15px;
  font-weight: 700;
  padding: 0 2px;
}
.lm-gradle { background: #2d7a47; color: #fff; }
.lm-go { background: #00add8; color: #fff; }
.lm-rust { background: #ce422b; color: #fff; }
.lm-npm { background: #cb3837; color: #fff; }
.lm-pnpm { background: #f69220; color: #1b1b1b; }
.lm-yarn { background: #2c8ebb; color: #fff; }
.lm-bun { background: #f472b6; color: #1b1b1b; }
.lm-python { background: linear-gradient(135deg, #3776ab 55%, #ffd343 55%); color: #fff; text-shadow: 0 1px 1px rgba(0,0,0,0.45); }
.lm-dotnet { background: #512bd4; color: #fff; }

.proj-title {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: baseline;
  gap: 5px;
  overflow: hidden;
}
.proj-name {
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.proj-meta {
  font-size: 11px;
  color: var(--vscode-descriptionForeground);
  white-space: nowrap;
  flex: none;
}
.proj-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  opacity: 0.72;
  flex: none;
}
.proj-head:hover .proj-actions { opacity: 1; }
.mini-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--vscode-foreground);
  cursor: pointer;
  padding: 0;
}
.mini-btn:hover { background: var(--vscode-toolbar-hoverBackground); }
.mini-btn.green { color: #59a869; }
.mini-btn.blue { color: #569cd6; }
.mini-btn svg { width: 13px; height: 13px; }

/* --- Per-Language Quick Action Strip (Go / Rust / Python / npm) --- */
.quick-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 4px 10px 6px 26px;
}
.pill-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 4px;
  border: 1px solid var(--vscode-panel-border);
  background: var(--vscode-editor-background);
  color: var(--vscode-foreground);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
}
.pill-btn:hover {
  background: var(--vscode-list-hoverBackground);
  border-color: var(--vscode-focusBorder);
}
.pill-btn.primary {
  border-color: rgba(89, 168, 105, 0.55);
  color: #6bc47c;
}
.pill-btn.sync {
  border-color: rgba(86, 156, 214, 0.55);
  color: #6cb6f0;
}
.pill-btn.rust-rel {
  border-color: rgba(206, 66, 43, 0.55);
  color: #e67e63;
}

/* --- Nested Tree Nodes (Lifecycle / Plugins / Dependencies) --- */
.group-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 3px 10px 3px 22px;
  cursor: pointer;
  font-size: 12.5px;
  color: var(--vscode-foreground);
}
.group-row:hover { background: var(--vscode-list-hoverBackground); }
.group-icon {
  display: inline-flex;
  align-items: center;
  color: var(--vscode-descriptionForeground);
  flex: none;
}
.group-icon svg { width: 14px; height: 14px; }
.group-count {
  font-size: 11px;
  color: var(--vscode-descriptionForeground);
  margin-left: auto;
}

.leaf-row {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 3px 10px 3px 40px;
  cursor: pointer;
  font-size: 12.5px;
}
.leaf-row.depth-3 { padding-left: 56px; }
.leaf-row:hover { background: var(--vscode-list-hoverBackground); }
.leaf-icon {
  display: inline-flex;
  align-items: center;
  flex: none;
  color: var(--vscode-descriptionForeground);
}
.leaf-icon svg { width: 13px; height: 13px; }
.leaf-icon.compile { color: #59a869; }
.leaf-icon.sync { color: #569cd6; }
.leaf-icon.clean { color: #d19a66; }
.leaf-icon.test { color: #b589d6; }
.leaf-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.leaf-desc {
  font-size: 11px;
  color: var(--vscode-descriptionForeground);
  max-width: 48%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.leaf-run {
  opacity: 0;
  flex: none;
}
.leaf-row:hover .leaf-run { opacity: 1; }
.skip-tag {
  font-size: 10px;
  padding: 0 4px;
  border-radius: 3px;
  background: rgba(209, 154, 102, 0.2);
  color: #e5b567;
  flex: none;
}
.scope-tag {
  font-size: 10px;
  padding: 0 4px;
  border-radius: 3px;
  background: var(--vscode-editor-background);
  border: 1px solid var(--vscode-panel-border);
  color: var(--vscode-descriptionForeground);
  flex: none;
}
.sub-header {
  padding: 3px 10px 2px 40px;
  font-size: 10.5px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  color: var(--vscode-descriptionForeground);
}
.dep-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 2.5px 10px 2.5px 40px;
  font-size: 12px;
}
.dep-row:hover { background: var(--vscode-list-hoverBackground); }
.dep-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dep-ver {
  font-size: 11px;
  font-family: var(--vscode-editor-font-family);
  color: var(--vscode-descriptionForeground);
  white-space: nowrap;
}
</style>
</head>
<body>
  <div class="toolbar">
    <button id="btnRefresh" class="tbtn" title="重新加载全部构建项目">
      <svg viewBox="0 0 16 16" fill="none"><path d="M13.2 6.5A5.3 5.3 0 1 0 12.6 11" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><path d="M13.5 3v3.8H9.7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
    </button>
    <button id="btnSyncAll" class="tbtn blue" title="加载 / 同步项目依赖">
      <svg viewBox="0 0 16 16" fill="none"><path d="M8 2.5v7.5m0 0-2.8-2.8M8 10l2.8-2.8M2.5 12.8h11" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
    </button>
    <button id="btnCompileAll" class="tbtn green" title="一键编译项目 (⌘F9 / Ctrl+F9)">
      <svg viewBox="0 0 16 16" fill="none"><path d="M9.8 2.4a1 1 0 0 0-1.42 0L6.3 4.48a1 1 0 0 0 0 1.42l.65.65-4.35 4.35a1.15 1.15 0 1 0 1.62 1.62l4.35-4.35.65.65a1 1 0 0 0 1.42 0l2.08-2.08a1 1 0 0 0 0-1.42l-.75-.75.85-.85a.65.65 0 0 0 0-.92l-.6-.6a.65.65 0 0 0-.92 0l-.85.85-.67-.65Z" fill="currentColor"/></svg>
    </button>
    <span class="tsep"></span>
    <button id="btnSkipTests" class="tbtn" title="切换跳过测试模式 (Maven -DskipTests / Gradle -x test)">
      <svg viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.3"/><path d="M4.2 4.2 11.8 11.8" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>
    </button>
    <button id="btnCustom" class="tbtn" title="执行自定义构建命令 (mvn / gradle / go / cargo / npm / pip / dotnet)">
      <svg viewBox="0 0 16 16" fill="none"><rect x="2" y="3" width="12" height="10" rx="1.8" stroke="currentColor" stroke-width="1.3"/><path d="m4.8 6.3 2 1.7-2 1.7M8.2 9.7h2.8" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>
    </button>
    <button id="btnStop" class="tbtn red" title="停止正在执行的构建任务" disabled>
      <svg viewBox="0 0 16 16" fill="none"><rect x="3.5" y="3.5" width="9" height="9" rx="1.4" fill="currentColor"/></svg>
    </button>
    <span class="tsp"></span>
    <button id="btnExpandAll" class="tbtn" title="全部展开">
      <svg viewBox="0 0 16 16" fill="none"><path d="m4.5 6 3.5-3 3.5 3M4.5 10l3.5 3 3.5-3" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>
    </button>
    <button id="btnCollapseAll" class="tbtn" title="全部折叠">
      <svg viewBox="0 0 16 16" fill="none"><path d="m4.5 3.5 3.5 3 3.5-3M4.5 12.5 8 9.5l3.5 3" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>
    </button>
  </div>

  <div class="filter-bar">
    <input id="search" class="search-input" type="search" placeholder="筛选模块、任务或依赖...">
    <div id="langTabs" class="lang-tabs hidden"></div>
  </div>

  <div id="error" class="error-box hidden" role="alert"></div>
  <div id="content" class="content"></div>
  <div class="status-bar">
    <span id="statusText">正在扫描项目…</span>
    <span id="skipBadge" class="skip-tag hidden">跳过测试</span>
  </div>

  <script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;

    this.viewDisposables.push(
      view.webview.onDidReceiveMessage(async (msg) => {
        if (!msg || typeof msg !== "object") return;
        try {
          switch (msg.type) {
            case "ready":
              await this.ensureLoaded();
              this.update();
              break;
            case "refresh":
              await this.refresh();
              break;
            case "runTask":
              await this.handlers.runTask(String(msg.projectId), String(msg.taskId));
              break;
            case "compileProject":
              await this.handlers.compileProject(String(msg.projectId));
              break;
            case "syncProject":
              await this.handlers.syncProject(String(msg.projectId));
              break;
            case "compileAll":
              await this.handlers.compileAll();
              break;
            case "syncAll":
              await this.handlers.syncAll();
              break;
            case "custom":
              await this.handlers.runCustom(typeof msg.projectId === "string" ? msg.projectId : undefined);
              break;
            case "toggleSkipTests":
              await this.handlers.toggleSkipTests();
              break;
            case "stop":
              this.handlers.stopAll();
              break;
            case "openFile":
              if (typeof msg.projectId === "string") await this.handlers.openFile(msg.projectId);
              break;
          }
        } catch (error: any) {
          void view.webview.postMessage({ type: "error", message: error?.message || String(error) });
        }
      }),
      view.onDidChangeVisibility(() => {
        if (view.visible) {
          void this.ensureLoaded()
            .then(() => this.update())
            .catch((error: any) => {
              void view.webview.postMessage({ type: "error", message: error?.message || String(error) });
            });
        }
      }),
      view.onDidDispose(() => {
        if (this.view === view) {
          this.view = undefined;
          this.clearViewDisposables();
        }
      }),
    );
  }

  dispose(): void {
    this.clearViewDisposables();
    this.projects = [];
    this.loaded = false;
    this.view = undefined;
  }
}
