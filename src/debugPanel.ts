import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { sessionConfigId } from "./sessions";

interface ConsoleEntry {
  id: number;
  category: "stdout" | "stderr" | "console" | "system" | "eval-in" | "eval-out";
  text: string;
  source?: string;
  line?: number;
}

const MAX_CONSOLE_LINES = 1000;
const MAX_CONSOLE_SESSIONS = 4;
const MAX_LINE_CHARS = 16384;
const MAX_SESSION_LOG_CHARS = 2 * 1024 * 1024;

export class DebugPanel
  implements vscode.WebviewViewProvider, vscode.Disposable
{
  private view?: vscode.WebviewView;
  private viewDisposables: vscode.Disposable[] = [];
  private paused = false;
  private stopReason = "";
  private threadId?: number;
  private frameId?: number;
  private generation = 0;
  private watches: string[] = [];
  private consoleLogs = new Map<string, ConsoleEntry[]>();
  private consoleChars = new Map<string, number>();
  private syncedLogsSessionId?: string;
  private activeSessionIds = new Set<string>();
  private pendingBatch: ConsoleEntry[] = [];
  private flushTimer?: ReturnType<typeof setTimeout>;
  private nextLogId = 1;
  private muted = false;
  private disposables: vscode.Disposable[] = [];

  constructor(private context: vscode.ExtensionContext) {
    const unified = context.workspaceState.get<string[]>("starttool.watches");
    const legacy = context.workspaceState.get<string[]>("starttool.panelWatches", []);
    this.watches = unified ?? legacy;
    this.disposables.push(
      vscode.debug.registerDebugAdapterTrackerFactory("*", {
        createDebugAdapterTracker: (session) => ({
          onDidSendMessage: (message) => {
            if (message.type !== "event") return;
            if (message.event === "output") {
              // Only buffer output for our own sessions or when the panel has been resolved.
              if (!this.view && !sessionConfigId(session)) return;
              const cat = message.body?.category;
              if (cat === "telemetry") return;
              let text = String(message.body?.output ?? "");
              if (!text) return;
              if (text.length > MAX_LINE_CHARS) {
                text = text.slice(0, MAX_LINE_CHARS) + "…(truncated)\n";
              }
              const category: ConsoleEntry["category"] =
                cat === "stderr"
                  ? "stderr"
                  : cat === "stdout"
                    ? "stdout"
                    : "console";
              this.appendLog(session.id, {
                id: this.nextLogId++,
                category,
                text,
                source: message.body?.source?.path,
                line: message.body?.line,
              });
              return;
            }
            if (session.id !== vscode.debug.activeDebugSession?.id) return;
            if (message.event === "stopped") {
              this.paused = true;
              this.stopReason = String(message.body?.reason || "");
              this.threadId = message.body?.threadId;
              this.frameId = undefined;
              // Never hijack focus from third-party debuggers; only auto-focus for our own sessions.
              if (sessionConfigId(session)) {
                void vscode.commands.executeCommand("starttool.debugPanel.focus");
              }
              void this.refresh(this.stopReason !== "step" ? "variables" : undefined);
            }
            if (
              ["continued", "terminated", "exited"].includes(message.event)
            ) {
              this.paused = false;
              this.frameId = undefined;
              if (message.event === "exited") {
                this.appendLog(session.id, {
                  id: this.nextLogId++,
                  category: "system",
                  text: `\n进程已结束，退出码: ${message.body?.exitCode ?? 0}\n`,
                });
              }
              void this.refresh();
            }
          },
        }),
      }),
      vscode.debug.onDidStartDebugSession((session) => {
        this.activeSessionIds.add(session.id);
        this.pruneConsoleSessions();
        if (this.view || sessionConfigId(session)) {
          this.appendLog(session.id, {
            id: this.nextLogId++,
            category: "system",
            text: `已启动调试会话: ${session.name}\n`,
          });
        }
        void this.refresh(sessionConfigId(session) ? "console" : undefined);
      }),
      vscode.debug.onDidChangeActiveDebugSession(() => {
        this.paused = false;
        this.frameId = undefined;
        this.clearPendingBatch();
        void this.refresh();
      }),
      vscode.debug.onDidTerminateDebugSession((session) => {
        this.activeSessionIds.delete(session.id);
        if (session.id === vscode.debug.activeDebugSession?.id) {
          this.paused = false;
          this.frameId = undefined;
        }
        this.pruneConsoleSessions();
        void this.refresh();
      }),
      vscode.debug.onDidChangeActiveStackItem((item) => {
        if (item instanceof vscode.DebugStackFrame) {
          this.paused = true;
          this.threadId = item.threadId;
          this.frameId = item.frameId;
          void this.refresh();
        }
      }),
    );
  }

  private clearViewDisposables(): void {
    for (const d of this.viewDisposables) d.dispose();
    this.viewDisposables = [];
  }

  private clearPendingBatch(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.pendingBatch = [];
  }

  private pruneConsoleSessions(): void {
    if (this.consoleLogs.size <= MAX_CONSOLE_SESSIONS) return;
    for (const sid of this.consoleLogs.keys()) {
      if (this.consoleLogs.size <= MAX_CONSOLE_SESSIONS) break;
      if (!this.activeSessionIds.has(sid)) {
        this.consoleLogs.delete(sid);
        this.consoleChars.delete(sid);
      }
    }
  }

  private appendLog(sessionId: string, entry: ConsoleEntry): void {
    let list = this.consoleLogs.get(sessionId);
    if (!list) {
      list = [];
      this.consoleLogs.set(sessionId, list);
      this.consoleChars.set(sessionId, 0);
      this.pruneConsoleSessions();
    }
    list.push(entry);
    let chars = (this.consoleChars.get(sessionId) || 0) + entry.text.length;
    if (list.length > MAX_CONSOLE_LINES) {
      const removed = list.splice(0, list.length - MAX_CONSOLE_LINES);
      for (const item of removed) chars -= item.text.length;
    }
    while (list.length > 1 && chars > MAX_SESSION_LOG_CHARS) {
      const dropped = list.shift();
      if (dropped) chars -= dropped.text.length;
    }
    this.consoleChars.set(sessionId, Math.max(0, chars));
    if (
      this.view?.visible &&
      (!vscode.debug.activeDebugSession ||
        vscode.debug.activeDebugSession.id === sessionId)
    ) {
      this.pendingBatch.push(entry);
      if (this.pendingBatch.length > MAX_CONSOLE_LINES) {
        this.pendingBatch.splice(0, this.pendingBatch.length - MAX_CONSOLE_LINES);
      }
      if (!this.flushTimer) {
        this.flushTimer = setTimeout(() => {
          this.flushTimer = undefined;
          const entries = this.pendingBatch;
          this.pendingBatch = [];
          if (entries.length && this.view?.visible) {
            void this.view.webview.postMessage({
              type: "consoleAppendBatch",
              entries,
            });
          }
        }, 50);
      }
    }
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.clearViewDisposables();
    this.clearPendingBatch();
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.context.extensionUri, "media"),
      ],
    };
    const nonce = randomBytes(16).toString("hex");
    const script = view.webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "media", "debug.js"),
    );

    view.webview.html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<style nonce="${nonce}">
* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; padding: 0; overflow: hidden; }
body {
  display: flex;
  flex-direction: column;
  font-family: var(--vscode-font-family);
  font-size: var(--vscode-font-size, 13px);
  color: var(--vscode-foreground);
  background: var(--vscode-panel-background, var(--vscode-editor-background));
}
.hidden { display: none !important; }

/* --- IDEA Debug Toolbar --- */
.toolbar {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 6px;
  min-height: 34px;
  padding: 3px 10px;
  border-bottom: 1px solid var(--vscode-panel-border);
  background: var(--vscode-sideBar-background);
}
.actions {
  display: flex;
  align-items: center;
  gap: 2px;
}
.tool-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--vscode-foreground);
  cursor: pointer;
}
.tool-btn:hover:not(:disabled) {
  background: var(--vscode-toolbar-hoverBackground);
}
.tool-btn:disabled {
  opacity: 0.35;
  cursor: default;
}
.tool-btn.pressed {
  background: var(--vscode-list-activeSelectionBackground);
  color: var(--vscode-list-activeSelectionForeground);
}
.sep {
  width: 1px;
  height: 16px;
  margin: 0 4px;
  background: var(--vscode-panel-border);
}
.tabs {
  display: flex;
  align-items: center;
  gap: 3px;
  margin-left: 4px;
}
.tab-btn {
  height: 24px;
  padding: 0 10px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--vscode-descriptionForeground);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.tab-btn:hover {
  background: var(--vscode-toolbar-hoverBackground);
  color: var(--vscode-foreground);
}
.tab-btn.active {
  background: var(--vscode-list-inactiveSelectionBackground);
  color: var(--vscode-foreground);
  font-weight: 600;
}
.spacer { flex: 1; }
.status-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--vscode-descriptionForeground);
  white-space: nowrap;
}
.dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--vscode-descriptionForeground);
}
.dot.running { background: #59a869; }
.dot.paused { background: #e2a43b; }
.text-btn {
  border: 0;
  background: transparent;
  color: var(--vscode-textLink-foreground);
  font: inherit;
  font-size: 11.5px;
  padding: 3px 6px;
  border-radius: 3px;
  cursor: pointer;
}
.text-btn:hover {
  background: var(--vscode-toolbar-hoverBackground);
}

/* --- Main Views --- */
.panel {
  flex: 1;
  min-height: 0;
  display: flex;
}

/* Threads & Variables Split */
.split {
  flex: 1;
  min-height: 0;
  display: flex;
}
.pane-left {
  width: 34%;
  min-width: 170px;
  max-width: 65%;
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.split-handle {
  width: 4px;
  cursor: col-resize;
  background: transparent;
  border-left: 1px solid var(--vscode-panel-border);
  flex: none;
}
.split-handle:hover {
  background: var(--vscode-focusBorder);
}
.pane-right {
  flex: 1;
  min-width: 200px;
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.thread-header {
  flex: none;
  padding: 5px 8px;
  border-bottom: 1px solid var(--vscode-panel-border);
}
select, input {
  color: var(--vscode-input-foreground);
  background: var(--vscode-input-background);
  border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
  border-radius: 4px;
  padding: 4px 7px;
  font: inherit;
}
select { width: 100%; }

.frames {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 4px;
}
.frame {
  display: flex;
  align-items: baseline;
  gap: 6px;
  width: 100%;
  padding: 4px 8px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--vscode-foreground);
  font: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.frame:hover { background: var(--vscode-list-hoverBackground); }
.frame.selected {
  background: var(--vscode-list-activeSelectionBackground);
  color: var(--vscode-list-activeSelectionForeground);
}
.frame.library .frame-name { opacity: 0.6; }
.frame-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.frame-file {
  flex: none;
  font-size: 11px;
  opacity: 0.72;
}

.eval-bar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 8px;
  border-bottom: 1px solid var(--vscode-panel-border);
}
.eval-bar input {
  flex: 1;
  min-width: 60px;
  font-family: var(--vscode-editor-font-family);
  font-size: 12px;
}
.small-btn {
  padding: 4px 8px;
  border: 0;
  border-radius: 4px;
  background: var(--vscode-button-secondaryBackground);
  color: var(--vscode-button-secondaryForeground);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
  white-space: nowrap;
}
.small-btn:hover { background: var(--vscode-button-secondaryHoverBackground); }

.vars-scroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 6px 10px;
}
.scope {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--vscode-descriptionForeground);
  padding: 6px 0 3px;
  text-transform: uppercase;
  letter-spacing: 0.03em;
}
.var-row {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 2px 4px;
  border-radius: 3px;
  font-family: var(--vscode-editor-font-family);
  font-size: 12px;
  line-height: 1.5;
}
.var-row:hover { background: var(--vscode-list-hoverBackground); }
.var-row:hover .var-actions { opacity: 1; }
.var-name { color: var(--vscode-debugTokenExpression-name, #9cdcfe); }
.var-type { color: var(--vscode-descriptionForeground); font-size: 11px; }
.var-eq { color: var(--vscode-descriptionForeground); }
.var-val {
  color: var(--vscode-debugTokenExpression-value, var(--vscode-foreground));
  word-break: break-word;
  white-space: pre-wrap;
}
.var-val.t-str { color: var(--vscode-debugTokenExpression-string, #ce9178); }
.var-val.t-num { color: var(--vscode-debugTokenExpression-number, #b5cea8); }
.var-val.t-bool { color: var(--vscode-debugTokenExpression-boolean, #569cd6); }
.var-actions {
  margin-left: auto;
  display: inline-flex;
  gap: 2px;
  opacity: 0;
}
.var-mini {
  border: 0;
  background: transparent;
  color: var(--vscode-descriptionForeground);
  cursor: pointer;
  padding: 0 4px;
  font-size: 11px;
}
.var-mini:hover { color: var(--vscode-foreground); }
details { margin-left: 10px; }
details > summary { cursor: pointer; list-style-position: outside; }
details > summary > .var-row { display: inline-flex; width: calc(100% - 14px); }

.empty-state {
  padding: 24px 16px;
  color: var(--vscode-descriptionForeground);
  font-size: 12.5px;
  line-height: 1.6;
}
.error-msg {
  padding: 6px 10px;
  color: var(--vscode-errorForeground);
  font-size: 12px;
}

/* --- IDEA Debug Console Tab --- */
.console-view {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.console-bar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-bottom: 1px solid var(--vscode-panel-border);
}
.console-bar input {
  width: 200px;
  font-size: 12px;
  padding: 3px 7px;
}
.console-output {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 8px 12px;
  font-family: var(--vscode-editor-font-family);
  font-size: var(--vscode-editor-font-size, 12.5px);
  line-height: 1.5;
  background: var(--vscode-editor-background);
  white-space: pre;
  user-select: text;
}
.console-output.wrap {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.log-line { min-height: 1.4em; }
.log-stderr { color: var(--vscode-errorForeground, #f48771); }
.log-system { color: var(--vscode-descriptionForeground); font-style: italic; }
.log-eval-in { color: var(--vscode-textLink-foreground); }
.log-eval-out { color: var(--vscode-debugTokenExpression-string, #89d185); }
.log-link {
  color: var(--vscode-textLink-foreground);
  text-decoration: underline;
  cursor: pointer;
}
.repl-bar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border-top: 1px solid var(--vscode-panel-border);
  background: var(--vscode-sideBar-background);
}
.repl-prompt {
  font-family: var(--vscode-editor-font-family);
  font-weight: 700;
  color: var(--vscode-textLink-foreground);
}
.repl-bar input {
  flex: 1;
  border: 0;
  background: transparent;
  font-family: var(--vscode-editor-font-family);
  font-size: 12.5px;
  padding: 3px 4px;
}
.repl-bar input:focus { outline: none; }
</style>
</head>
<body>
  <header class="toolbar">
    <div class="actions">
      <button class="tool-btn" data-action="restart" title="重新调试 (Rerun)">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M12.5 6.5A4.8 4.8 0 1 0 12.1 10.6" stroke="#59A869" stroke-width="1.5" stroke-linecap="round"/><path d="M12.8 3.2V6.7H9.3" stroke="#59A869" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
      <button class="tool-btn" data-action="stop" title="停止 (Stop)">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><rect x="3" y="3" width="10" height="10" rx="1.6" fill="#E05252"/></svg>
      </button>
      <span class="sep"></span>
      <button class="tool-btn" data-action="continue" title="继续运行 (Resume F9)">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M3.5 3v10M6.5 3.2 13 8l-6.5 4.8V3.2Z" stroke="#59A869" fill="#59A869" stroke-width="1.3" stroke-linejoin="round"/></svg>
      </button>
      <button class="tool-btn" data-action="pause" title="暂停 (Pause)">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><rect x="4" y="3" width="2.6" height="10" rx="0.8" fill="currentColor"/><rect x="9.4" y="3" width="2.6" height="10" rx="0.8" fill="currentColor"/></svg>
      </button>
      <button class="tool-btn" data-action="next" title="单步跳过 (Step Over)">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M3 10a5 5 0 0 1 9.5-2" stroke="#4A9EFF" stroke-width="1.5" stroke-linecap="round"/><path d="M12.8 4.8V8.2H9.4" stroke="#4A9EFF" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="8" cy="12.5" r="1.4" fill="currentColor"/></svg>
      </button>
      <button class="tool-btn" data-action="stepIn" title="单步进入 (Step Into)">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M8 2.5v8M5 7.8 8 10.8l3-3" stroke="#4A9EFF" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="8" cy="13.2" r="1.3" fill="currentColor"/></svg>
      </button>
      <button class="tool-btn" data-action="stepOut" title="单步跳出 (Step Out)">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M8 10.5v-8M5 5.3 8 2.3l3 3" stroke="#4A9EFF" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="8" cy="13.2" r="1.3" fill="currentColor"/></svg>
      </button>
      <span class="sep"></span>
      <button class="tool-btn" data-action="viewBreakpoints" title="查看所有断点">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><circle cx="6.5" cy="6.5" r="3.2" fill="#E05252"/><circle cx="10.5" cy="10.5" r="2.8" fill="#E05252" fill-opacity="0.55"/></svg>
      </button>
      <button class="tool-btn" id="muteBtn" data-action="muteBreakpoints" title="静音/取消静音断点">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="3.5" stroke="currentColor" stroke-width="1.4"/><path d="M3 13 13 3" stroke="#E05252" stroke-width="1.5" stroke-linecap="round"/></svg>
      </button>
      <button class="tool-btn" data-action="refresh" title="刷新">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M13 8a5 5 0 1 1-1.3-3.4M13 2.8v2.8h-2.8" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
    </div>

    <div class="tabs" role="tablist">
      <button id="tabVariables" type="button" role="tab" class="tab-btn active" data-tab="variables">线程和变量</button>
      <button id="tabConsole" type="button" role="tab" class="tab-btn" data-tab="console">控制台</button>
    </div>

    <div class="spacer"></div>
    <button class="text-btn" data-action="nativeConsole" title="切换到 VS Code 原生调试控制台">原生控制台</button>
    <span class="status-pill"><span id="statusDot" class="dot"></span><span id="status">未调试</span></span>
  </header>

  <div class="panel">
    <!-- Tab 1: Threads & Variables -->
    <div id="viewVariables" class="split">
      <section id="paneLeft" class="pane-left">
        <div class="thread-header">
          <select id="threads" aria-label="线程"></select>
        </div>
        <div id="frames" class="frames"></div>
      </section>
      <div id="splitHandle" class="split-handle" title="拖动调整宽度"></div>
      <section class="pane-right">
        <form id="watchForm" class="eval-bar">
          <input id="expression" placeholder="输入表达式求值或添加监视（支持 ↑/↓ 历史）" aria-label="监视表达式">
          <button type="button" id="evalOnceBtn" class="small-btn">求值</button>
          <button type="submit" class="small-btn">＋ 监视</button>
        </form>
        <div class="vars-scroll">
          <div id="evalResult"></div>
          <div id="watches"></div>
          <div id="variables"></div>
          <div id="error" class="error-msg hidden" role="alert"></div>
        </div>
      </section>
    </div>

    <!-- Tab 2: IDEA-style Debug Console -->
    <div id="viewConsole" class="console-view hidden">
      <div class="console-bar">
        <input id="consoleFilter" type="search" placeholder="过滤控制台日志...">
        <button id="wrapBtn" type="button" class="small-btn">自动换行</button>
        <button id="clearBtn" type="button" class="small-btn">清空</button>
        <div class="spacer"></div>
        <button id="nativeTerminalBtn" type="button" class="text-btn" data-action="nativeTerminal">打开原生终端</button>
      </div>
      <div id="consoleOutput" class="console-output wrap"></div>
      <form id="replForm" class="repl-bar">
        <span class="repl-prompt">&gt;</span>
        <input id="replInput" placeholder="在当前栈帧中求值表达式 (REPL)..." autocomplete="off">
      </form>
    </div>
  </div>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;

    this.viewDisposables.push(
      view.webview.onDidReceiveMessage(async (message) => {
        if (!message || typeof message !== "object") return;
        try {
          const session = vscode.debug.activeDebugSession;
          if (message.type === "ready" || message.action === "refresh") {
            await this.refresh(undefined, message.type === "ready");
            return;
          }
          if (message.type === "openFile" && message.file) {
            await this.openSource(message.file, Number(message.line || 1));
            return;
          }
          if (message.type === "copy" && typeof message.text === "string") {
            await vscode.env.clipboard.writeText(message.text);
            return;
          }
          if (message.type === "clearConsole") {
            if (session) {
              this.consoleLogs.set(session.id, []);
              this.consoleChars.set(session.id, 0);
            }
            return;
          }
          if (message.type === "action") {
            if (message.action === "nativeConsole") {
              await vscode.commands.executeCommand(
                "workbench.debug.action.focusRepl",
              );
              return;
            }
            if (message.action === "nativeTerminal") {
              await vscode.commands.executeCommand(
                "workbench.action.terminal.focus",
              );
              return;
            }
            if (message.action === "viewBreakpoints") {
              await vscode.commands.executeCommand(
                "workbench.debug.action.focusBreakpointsView",
              );
              return;
            }
            if (message.action === "muteBreakpoints") {
              this.muted = !this.muted;
              await vscode.commands.executeCommand(
                "workbench.debug.viewlet.action.toggleBreakpointsActivatedAction",
              );
              view.webview.postMessage({ type: "muted", muted: this.muted });
              return;
            }
            if (!session) throw new Error("请先启动调试");
            if (message.action === "stop")
              await vscode.debug.stopDebugging(session);
            else if (message.action === "restart")
              await vscode.commands.executeCommand(
                "workbench.action.debug.restart",
              );
            else if (
              ["continue", "pause", "next", "stepIn", "stepOut"].includes(
                message.action,
              )
            ) {
              await session.customRequest(message.action, {
                threadId: this.threadId,
              });
            }
            return;
          }

          if (!session) throw new Error("请先启动调试");

          if (message.type === "thread") {
            this.threadId = Number(message.id);
            this.frameId = undefined;
            await this.refresh();
          }
          if (message.type === "frame") {
            this.frameId = Number(message.id);
            await this.refresh();
            if (message.source) {
              await this.openSource(message.source, Number(message.line || 1));
            }
          }
          if (message.type === "variables") {
            if (!this.paused) return;
            const generation = this.generation;
            const response = await session.customRequest("variables", {
              variablesReference: Number(message.reference),
            });
            view.webview.postMessage({
              type: "variables",
              reference: message.reference,
              variables: response.variables || [],
              generation,
            });
          }
          if (message.type === "evaluate" && String(message.expression).trim()) {
            const expr = String(message.expression).trim();
            const r = await session.customRequest("evaluate", {
              expression: expr,
              frameId: this.frameId,
              context: message.context || "repl",
            });
            if (message.context === "repl") {
              this.appendLog(session.id, {
                id: this.nextLogId++,
                category: "eval-in",
                text: `> ${expr}\n`,
              });
              this.appendLog(session.id, {
                id: this.nextLogId++,
                category: "eval-out",
                text: `${r.result}\n`,
              });
            } else {
              view.webview.postMessage({
                type: "evalResult",
                name: expr,
                value: r.result,
                varType: r.type || "",
                variablesReference: r.variablesReference || 0,
              });
            }
          }
          if (message.type === "watch" && String(message.expression).trim()) {
            const expr = String(message.expression).trim();
            this.watches = this.context.workspaceState.get("starttool.watches", this.watches);
            if (!this.watches.includes(expr)) {
              this.watches = [...this.watches, expr];
              await this.context.workspaceState.update(
                "starttool.watches",
                this.watches,
              );
            }
            await this.refresh();
          }
          if (message.type === "removeWatch") {
            this.watches = this.context.workspaceState.get("starttool.watches", this.watches);
            this.watches = this.watches.filter((_, i) => i !== message.index);
            await this.context.workspaceState.update(
              "starttool.watches",
              this.watches,
            );
            await this.refresh();
          }
        } catch (error: any) {
          view.webview.postMessage({ type: "error", message: error.message });
        }
      }),
      view.onDidChangeVisibility(() => {
        if (view.visible) {
          this.clearPendingBatch();
          void this.refresh(undefined, true);
        }
      }),
      view.onDidDispose(() => {
        if (this.view === view) {
          this.view = undefined;
          this.syncedLogsSessionId = undefined;
          this.clearPendingBatch();
          this.clearViewDisposables();
        }
      }),
    );
    void this.refresh(undefined, true);
  }

  private async openSource(filePath: string, line: number): Promise<void> {
    let resolved = filePath;
    if (!path.isAbsolute(resolved)) {
      const folders = vscode.workspace.workspaceFolders || [];
      let matched: string | undefined;
      for (const folder of folders) {
        const candidate = path.resolve(folder.uri.fsPath, resolved);
        try {
          await fs.access(candidate);
          matched = candidate;
          break;
        } catch { /* try next folder */ }
      }
      resolved = matched || (folders[0] ? path.resolve(folders[0].uri.fsPath, resolved) : resolved);
    }
    const targetLine = Math.max(0, line - 1);
    await vscode.window.showTextDocument(vscode.Uri.file(resolved), {
      selection: new vscode.Range(targetLine, 0, targetLine, 0),
      preserveFocus: true,
    });
  }

  private async refresh(
    switchTab?: "variables" | "console",
    forceSyncLogs = false,
  ): Promise<void> {
    const generation = ++this.generation;
    const session = vscode.debug.activeDebugSession;
    if (!this.view?.visible) return;
    this.watches = this.context.workspaceState.get("starttool.watches", this.watches);
    const currentSessionKey = session?.id ?? "";
    const shouldSendLogs = forceSyncLogs || this.syncedLogsSessionId !== currentSessionKey;
    const logs = shouldSendLogs
      ? session
        ? this.consoleLogs.get(session.id) || []
        : []
      : undefined;

    if (!session || !this.paused) {
      if (shouldSendLogs) this.syncedLogsSessionId = currentSessionKey;
      this.view.webview.postMessage({
        type: "state",
        generation,
        active: !!session,
        name: session?.name || "",
        paused: false,
        muted: this.muted,
        switchTab,
        threads: [],
        frames: [],
        scopes: [],
        watches: [],
        ...(logs !== undefined ? { logs } : {}),
        message: session
          ? "程序正在运行中；命中断点或点击暂停后在此查看线程、调用栈和变量，也可切换到「控制台」查看输出。"
          : "未启动调试。点击顶部或入口左侧的调试按钮启动会话。",
      });
      return;
    }

    try {
      const threads = (await session.customRequest("threads")).threads || [];
      this.threadId = threads.some((t: any) => t.id === this.threadId)
        ? this.threadId
        : threads[0]?.id;
      const frames =
        this.threadId !== undefined
          ? (
              await session.customRequest("stackTrace", {
                threadId: this.threadId,
                startFrame: 0,
                levels: 100,
              })
            ).stackFrames || []
          : [];
      this.frameId = frames.some((f: any) => f.id === this.frameId)
        ? this.frameId
        : frames[0]?.id;
      const scopes =
        this.frameId !== undefined
          ? (await session.customRequest("scopes", { frameId: this.frameId }))
              .scopes || []
          : [];
      const loaded = await Promise.all(
        scopes.map(async (s: any) => {
          try {
            return {
              ...s,
              variables:
                (
                  await session.customRequest("variables", {
                    variablesReference: s.variablesReference,
                  })
                ).variables || [],
            };
          } catch {
            return { ...s, variables: [] };
          }
        }),
      );
      const watches = await Promise.all(
        this.watches.map(async (expression, index) => {
          try {
            const r = await session.customRequest("evaluate", {
              expression,
              frameId: this.frameId,
              context: "watch",
            });
            return {
              index,
              name: expression,
              value: r.result,
              type: r.type || "",
              variablesReference: r.variablesReference || 0,
            };
          } catch (e: any) {
            return {
              index,
              name: expression,
              value: e.message,
              type: "",
              variablesReference: 0,
            };
          }
        }),
      );
      if (generation === this.generation) {
        if (shouldSendLogs) this.syncedLogsSessionId = currentSessionKey;
        this.view.webview.postMessage({
          type: "state",
          generation,
          active: true,
          name: session.name,
          paused: true,
          muted: this.muted,
          switchTab,
          threads,
          threadId: this.threadId,
          frames,
          frameId: this.frameId,
          scopes: loaded,
          watches,
          ...(logs !== undefined ? { logs } : {}),
        });
      }
    } catch (error: any) {
      if (generation === this.generation) {
        this.view.webview.postMessage({
          type: "error",
          message: error.message,
        });
      }
    }
  }

  dispose(): void {
    this.clearPendingBatch();
    this.clearViewDisposables();
    this.disposables.forEach((d) => d.dispose());
    this.consoleLogs.clear();
    this.consoleChars.clear();
    this.activeSessionIds.clear();
    this.syncedLogsSessionId = undefined;
  }
}
