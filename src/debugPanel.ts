import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { sessionConfigId } from "./sessions";
import {
  DebugSessionStateTracker,
  StateTransition,
  isNotSuspendedError,
} from "./debugState";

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
const STEP_CLEAR_DELAY_MS = 120;

const DEBUG_ACTION_COMMANDS: Record<string, string> = {
  continue: "workbench.action.debug.continue",
  pause: "workbench.action.debug.pause",
  next: "workbench.action.debug.stepOver",
  stepIn: "workbench.action.debug.stepInto",
  stepOut: "workbench.action.debug.stepOut",
};

export class DebugPanel
  implements vscode.WebviewViewProvider, vscode.Disposable
{
  private view?: vscode.WebviewView;
  private viewDisposables: vscode.Disposable[] = [];
  private tracker = new DebugSessionStateTracker();
  private displayedSessionId?: string;
  private stepClearTimer?: ReturnType<typeof setTimeout>;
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
          onWillReceiveMessage: (message) => {
            this.tracker.onWillReceiveMessage(session.id, message);
          },
          onDidSendMessage: (message) => {
            if (message?.type === "event" && message.event === "output") {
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
            const transition = this.tracker.onDidSendMessage(
              session.id,
              message,
            );
            this.handleSessionTransition(session, transition);
          },
          onWillStopSession: () => {
            this.handleSessionTransition(
              session,
              this.tracker.onSessionEnded(session.id),
            );
          },
          onExit: () => {
            this.handleSessionTransition(
              session,
              this.tracker.onSessionEnded(session.id),
            );
          },
        }),
      }),
      vscode.debug.onDidStartDebugSession((session) => {
        this.activeSessionIds.add(session.id);
        this.tracker.onSessionStarted(session.id);
        this.pruneConsoleSessions();
        if (this.view || sessionConfigId(session)) {
          this.appendLog(session.id, {
            id: this.nextLogId++,
            category: "system",
            text: `已启动调试会话: ${session.name}\n`,
          });
        }
        this.clearStepTimer();
        void this.refresh(sessionConfigId(session) ? "console" : undefined);
      }),
      vscode.debug.onDidChangeActiveDebugSession((session) => {
        this.clearStepTimer();
        this.clearPendingBatch();
        const activeItem = vscode.debug.activeStackItem;
        if (
          session &&
          activeItem instanceof vscode.DebugStackFrame &&
          activeItem.session.id === session.id
        ) {
          this.tracker.setActiveStackFrame(
            session.id,
            activeItem.threadId,
            activeItem.frameId,
          );
        }
        void this.refresh();
      }),
      vscode.debug.onDidTerminateDebugSession((session) => {
        this.activeSessionIds.delete(session.id);
        const transition = this.tracker.onSessionEnded(session.id);
        this.pruneConsoleSessions();
        if (
          session.id === vscode.debug.activeDebugSession?.id ||
          session.id === this.displayedSessionId ||
          transition.changed
        ) {
          this.clearStepTimer();
          void this.refresh();
        }
      }),
      vscode.debug.onDidChangeActiveStackItem((item) => {
        if (item instanceof vscode.DebugStackFrame) {
          const transition = this.tracker.setActiveStackFrame(
            item.session.id,
            item.threadId,
            item.frameId,
          );
          if (
            transition.changed &&
            item.session.id === vscode.debug.activeDebugSession?.id
          ) {
            this.clearStepTimer();
            void this.refresh();
          }
          return;
        }
        if (item === undefined) {
          const targetId =
            vscode.debug.activeDebugSession?.id ?? this.displayedSessionId;
          const transition = this.tracker.onActiveStackItemCleared(targetId);
          if (transition.changed) {
            this.clearStepTimer();
            void this.refresh();
          }
        }
      }),
    );
  }

  private clearStepTimer(): void {
    if (this.stepClearTimer) {
      clearTimeout(this.stepClearTimer);
      this.stepClearTimer = undefined;
    }
  }

  private handleSessionTransition(
    session: vscode.DebugSession,
    transition: StateTransition,
  ): void {
    if (transition.exitCode !== undefined) {
      if (this.view || sessionConfigId(session) || this.consoleLogs.has(session.id)) {
        this.appendLog(session.id, {
          id: this.nextLogId++,
          category: "system",
          text: `\n进程已结束，退出码: ${transition.exitCode}\n`,
        });
      }
    }
    if (!transition.changed && transition.refresh === "none") return;

    const activeId = vscode.debug.activeDebugSession?.id;
    if (session.id !== activeId && session.id !== this.displayedSessionId) {
      return;
    }

    if (transition.stoppedReason !== undefined) {
      this.clearStepTimer();
      // Never hijack focus from third-party debuggers; only auto-focus for our own sessions.
      if (sessionConfigId(session)) {
        void vscode.commands.executeCommand("starttool.debugPanel.focus");
      }
      void this.refresh(
        transition.stoppedReason !== "step" ? "variables" : undefined,
      );
      return;
    }

    if (transition.refresh === "immediate") {
      this.clearStepTimer();
      void this.refresh();
      return;
    }

    if (transition.refresh === "debounced") {
      // Immediately invalidate any in-flight refresh from before the step.
      this.generation++;
      this.clearStepTimer();
      const sessionId = session.id;
      this.stepClearTimer = setTimeout(() => {
        this.stepClearTimer = undefined;
        this.tracker.clearStepping(sessionId);
        void this.refresh();
      }, STEP_CLEAR_DELAY_MS);
    }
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
:root {
  --dbg-border: var(--vscode-panel-border, rgba(255, 255, 255, 0.09));
  --dbg-border-soft: rgba(255, 255, 255, 0.07);
  --dbg-surface: rgba(255, 255, 255, 0.03);
  --dbg-surface-hover: var(--vscode-toolbar-hoverBackground, rgba(255, 255, 255, 0.08));
  --dbg-input-bg: rgba(12, 15, 22, 0.42);
  --dbg-input-focus: rgba(12, 15, 22, 0.64);
  --dbg-accent: var(--vscode-focusBorder, #4b8bff);
  --dbg-fg: var(--vscode-foreground, #d0d3d9);
  --dbg-dim: var(--vscode-descriptionForeground, #8b919a);
  --dbg-sel-bg: rgba(53, 116, 240, 0.28);
  --dbg-sel-fg: #f4f8ff;
}
body.vscode-light {
  --dbg-border-soft: rgba(15, 23, 42, 0.08);
  --dbg-surface: rgba(15, 23, 42, 0.03);
  --dbg-input-bg: rgba(255, 255, 255, 0.85);
  --dbg-input-focus: #ffffff;
  --dbg-sel-bg: rgba(53, 116, 240, 0.16);
  --dbg-sel-fg: #0f254a;
}
* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; padding: 0; overflow: hidden; }
html { background: transparent; }
body {
  display: flex;
  flex-direction: column;
  font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  font-size: 12px;
  color: var(--dbg-fg);
  background: var(--vscode-panel-background, var(--vscode-editor-background));
  -webkit-font-smoothing: antialiased;
}
button {
  appearance: none;
  -webkit-appearance: none;
  outline: none;
}
button:focus-visible {
  box-shadow: 0 0 0 2px rgba(75, 139, 255, 0.45);
}
.hidden { display: none !important; }

/* Custom subtle scrollbars */
::-webkit-scrollbar { width: 7px; height: 7px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb { background: rgba(140, 150, 168, 0.22); border-radius: 4px; }
::-webkit-scrollbar-thumb:hover { background: rgba(140, 150, 168, 0.4); }

/* --- IDEA Debug Toolbar --- */
.toolbar {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  min-height: 36px;
  padding: 0 12px;
  border-bottom: 1px solid var(--dbg-border);
  background: var(--dbg-surface);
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
  border-radius: 6px;
  background: transparent;
  color: var(--dbg-fg);
  cursor: pointer;
  transition: background-color 0.12s ease, transform 0.1s ease, opacity 0.12s ease;
}
.tool-btn:hover:not(:disabled) {
  background: var(--dbg-surface-hover);
}
.tool-btn:active:not(:disabled) {
  transform: scale(0.93);
}
.tool-btn:disabled {
  opacity: 0.3;
  cursor: default;
}
.tool-btn.pressed {
  background: var(--dbg-sel-bg);
  color: var(--dbg-sel-fg);
  box-shadow: inset 0 0 0 1px rgba(92, 155, 255, 0.45);
}
.sep {
  width: 1px;
  height: 15px;
  margin: 0 4px;
  background: var(--dbg-border);
  opacity: 0.85;
}
.tabs {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  height: 36px;
  margin-left: 2px;
}
.tab-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 36px;
  padding: 0 10px;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--dbg-dim);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: color 0.14s ease;
}
.tab-btn:hover {
  color: var(--dbg-fg);
}
.tab-btn.active {
  color: var(--dbg-fg);
  font-weight: 600;
}
.tab-btn.active::after {
  content: "";
  position: absolute;
  left: 6px;
  right: 6px;
  bottom: 0;
  height: 2px;
  border-radius: 2px 2px 0 0;
  background: var(--dbg-accent);
}
.spacer { flex: 1; }
.status-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 22px;
  padding: 0 9px;
  border-radius: 11px;
  background: rgba(255, 255, 255, 0.055);
  border: 1px solid var(--dbg-border-soft);
  font-size: 11px;
  font-weight: 500;
  color: var(--dbg-dim);
  white-space: nowrap;
}
body.vscode-light .status-pill {
  background: rgba(15, 23, 42, 0.05);
}
.dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--dbg-dim);
  flex: none;
}
.dot.running {
  background: #57c278;
  box-shadow: 0 0 0 3px rgba(87, 194, 120, 0.22);
}
.dot.paused {
  background: #f0b144;
  box-shadow: 0 0 0 3px rgba(240, 177, 68, 0.24);
}
.text-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--vscode-textLink-foreground, #68aef8);
  font: inherit;
  font-size: 11.5px;
  font-weight: 500;
  padding: 0 8px;
  border-radius: 5px;
  cursor: pointer;
  transition: background-color 0.12s ease, border-color 0.12s ease;
}
.text-btn:hover {
  background: var(--dbg-surface-hover);
  border-color: var(--dbg-border-soft);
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
  width: 32%;
  min-width: 190px;
  max-width: 60%;
  display: flex;
  flex-direction: column;
  min-height: 0;
  background: rgba(0, 0, 0, 0.06);
}
body.vscode-light .pane-left {
  background: rgba(15, 23, 42, 0.015);
}
.split-handle {
  position: relative;
  width: 5px;
  cursor: col-resize;
  background: transparent;
  flex: none;
}
.split-handle::after {
  content: "";
  position: absolute;
  top: 0;
  bottom: 0;
  left: 2px;
  width: 1px;
  background: var(--dbg-border);
  transition: background-color 0.15s ease, width 0.15s ease, left 0.15s ease;
}
.split-handle:hover::after {
  left: 1px;
  width: 3px;
  background: var(--dbg-accent);
}
.pane-right {
  flex: 1;
  min-width: 220px;
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.pane-subhead {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  height: 36px;
  padding: 0 10px;
  border-bottom: 1px solid var(--dbg-border);
  background: var(--dbg-surface);
}
.subhead-label {
  flex: none;
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.05em;
  text-transform: uppercase;
  color: var(--dbg-dim);
}
.thread-header {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  height: 36px;
  padding: 0 10px;
  border-bottom: 1px solid var(--dbg-border);
  background: var(--dbg-surface);
}
select, input {
  color: var(--vscode-input-foreground, var(--dbg-fg));
  background: var(--dbg-input-bg);
  border: 1px solid var(--vscode-input-border, var(--dbg-border));
  border-radius: 6px;
  height: 25px;
  padding: 0 8px;
  font: inherit;
  font-size: 11.5px;
  outline: none;
  transition: border-color 0.14s ease, background-color 0.14s ease, box-shadow 0.14s ease;
}
select:focus, input:focus {
  border-color: var(--dbg-accent);
  background: var(--dbg-input-focus);
  box-shadow: 0 0 0 2px rgba(75, 139, 255, 0.16);
}
select {
  flex: 1;
  min-width: 0;
  width: 100%;
  cursor: pointer;
}
select option {
  background: var(--vscode-dropdown-background, #23262e);
  color: var(--vscode-dropdown-foreground, var(--dbg-fg));
}

.frames {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 6px;
}
.frames:empty::after {
  content: "暂无调用栈帧";
  display: block;
  padding: 20px 10px;
  text-align: center;
  color: var(--dbg-dim);
  opacity: 0.65;
  font-size: 11.5px;
}
.frame {
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 26px;
  padding: 0 9px;
  margin-bottom: 1px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--dbg-fg);
  font: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
  transition: background-color 0.1s ease;
}
.frame:hover { background: var(--vscode-list-hoverBackground, rgba(255, 255, 255, 0.06)); }
.frame.selected {
  background: var(--dbg-sel-bg);
  color: var(--dbg-sel-fg);
  font-weight: 500;
  box-shadow: inset 0 0 0 1px rgba(92, 155, 255, 0.4);
}
.frame.selected::before {
  content: "";
  position: absolute;
  left: 0;
  top: 4px;
  bottom: 4px;
  width: 3px;
  border-radius: 0 2px 2px 0;
  background: var(--dbg-accent);
}
.frame.library .frame-name { opacity: 0.52; }
.frame-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--vscode-editor-font-family, monospace);
  font-size: 11.5px;
}
.frame-file {
  flex: none;
  font-size: 10.5px;
  color: var(--dbg-dim);
  font-variant-numeric: tabular-nums;
}
.frame.selected .frame-file {
  color: var(--dbg-sel-fg);
  opacity: 0.85;
}

.eval-bar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  height: 36px;
  padding: 0 10px;
  border-bottom: 1px solid var(--dbg-border);
  background: var(--dbg-surface);
}
.eval-bar input {
  flex: 1;
  min-width: 60px;
  font-family: var(--vscode-editor-font-family, monospace);
  font-size: 11.5px;
}
.small-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 25px;
  padding: 0 10px;
  border: 1px solid var(--dbg-border-soft);
  border-radius: 6px;
  background: var(--vscode-button-secondaryBackground, rgba(255, 255, 255, 0.08));
  color: var(--vscode-button-secondaryForeground, var(--dbg-fg));
  font: inherit;
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.12s ease, border-color 0.12s ease, transform 0.1s ease;
}
.small-btn:hover {
  background: var(--vscode-button-secondaryHoverBackground, rgba(255, 255, 255, 0.14));
  border-color: rgba(255, 255, 255, 0.16);
}
.small-btn:active { transform: scale(0.96); }
.small-btn.accent {
  background: rgba(75, 139, 255, 0.22);
  border: 1px solid rgba(75, 139, 255, 0.45);
  color: #cfe1ff;
}
.small-btn.accent:hover {
  background: rgba(75, 139, 255, 0.34);
  border-color: rgba(110, 165, 255, 0.65);
}
body.vscode-light .small-btn.accent {
  background: rgba(53, 116, 240, 0.12);
  border-color: rgba(53, 116, 240, 0.35);
  color: #174ea6;
}

.vars-scroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 8px 12px 14px;
}
.scope {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 10.5px;
  font-weight: 700;
  color: var(--dbg-dim);
  padding: 8px 4px 4px;
  margin-top: 2px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  border-bottom: 1px solid var(--dbg-border-soft);
  margin-bottom: 4px;
}
.var-row {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 3px 6px;
  border-radius: 5px;
  font-family: var(--vscode-editor-font-family, monospace);
  font-size: 12px;
  line-height: 1.5;
  transition: background-color 0.1s ease;
}
.var-row:hover { background: var(--vscode-list-hoverBackground, rgba(255, 255, 255, 0.06)); }
.var-row:hover .var-actions { opacity: 1; }
.var-name { color: var(--vscode-debugTokenExpression-name, #9cdcfe); font-weight: 500; }
.var-type {
  color: var(--dbg-dim);
  font-size: 10.5px;
  padding: 0 4px;
  border-radius: 3px;
  background: rgba(255, 255, 255, 0.05);
}
.var-eq { color: var(--dbg-dim); opacity: 0.7; }
.var-val {
  color: var(--vscode-debugTokenExpression-value, var(--dbg-fg));
  word-break: break-word;
  white-space: pre-wrap;
}
.var-val.t-str { color: var(--vscode-debugTokenExpression-string, #ce9178); }
.var-val.t-num { color: var(--vscode-debugTokenExpression-number, #b5cea8); }
.var-val.t-bool { color: var(--vscode-debugTokenExpression-boolean, #569cd6); }
.var-actions {
  margin-left: auto;
  display: inline-flex;
  gap: 3px;
  opacity: 0;
  transition: opacity 0.12s ease;
}
.var-mini {
  border: 1px solid var(--dbg-border-soft);
  border-radius: 4px;
  background: rgba(255, 255, 255, 0.06);
  color: var(--dbg-dim);
  cursor: pointer;
  padding: 1px 6px;
  font-family: var(--vscode-font-family, sans-serif);
  font-size: 10.5px;
}
.var-mini:hover { color: var(--dbg-fg); background: var(--dbg-surface-hover); }
details {
  margin-left: 10px;
  padding-left: 8px;
  border-left: 1px solid var(--dbg-border-soft);
}
details > summary { cursor: pointer; list-style-position: outside; }
details > summary > .var-row { display: inline-flex; width: calc(100% - 14px); }

/* Centered Idle Empty State Card */
.empty-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  gap: 8px;
  max-width: 360px;
  margin: 28px auto;
  padding: 20px 24px;
  border-radius: 10px;
  background: rgba(20, 24, 34, 0.36);
  border: 1px solid var(--dbg-border-soft);
  color: var(--dbg-dim);
  font-size: 12px;
  line-height: 1.65;
  backdrop-filter: blur(8px);
}
body.vscode-light .empty-state {
  background: rgba(255, 255, 255, 0.7);
}
.empty-state::before {
  content: "";
  width: 34px;
  height: 34px;
  border-radius: 9px;
  background: rgba(87, 194, 120, 0.14) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none'%3E%3Cpath d='M8 2.2c1.38 0 2.5 1.12 2.5 2.5v.3h-5v-.3c0-1.38 1.12-2.5 2.5-2.5Z' stroke='%2357c278' stroke-width='1.3'/%3E%3Crect x='4.5' y='5' width='7' height='8.5' rx='3.5' fill='%2357c278' fill-opacity='0.22' stroke='%2357c278' stroke-width='1.3'/%3E%3Cpath d='M2 5.2 4.5 6.5M14 5.2 11.5 6.5M1.5 9.2H4.5M11.5 9.2H14.5M2.2 13 4.8 11.6M13.8 13 11.2 11.6' stroke='%2357c278' stroke-width='1.2' stroke-linecap='round'/%3E%3C/svg%3E") center/18px 18px no-repeat;
  border: 1px solid rgba(87, 194, 120, 0.28);
}
.error-msg {
  margin: 8px 0;
  padding: 8px 12px;
  border-radius: 6px;
  background: rgba(224, 82, 82, 0.12);
  border: 1px solid rgba(224, 82, 82, 0.35);
  color: var(--vscode-errorForeground, #f48771);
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
  height: 36px;
  padding: 0 12px;
  border-bottom: 1px solid var(--dbg-border);
  background: var(--dbg-surface);
}
.console-bar input {
  width: 240px;
  font-size: 11.5px;
}
.console-output {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 10px 14px;
  font-family: var(--vscode-editor-font-family, monospace);
  font-size: var(--vscode-editor-font-size, 12px);
  line-height: 1.55;
  background: rgba(0, 0, 0, 0.12);
  white-space: pre;
  user-select: text;
}
body.vscode-light .console-output {
  background: var(--vscode-editor-background);
}
.console-output.wrap {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.log-line { min-height: 1.45em; }
.log-stderr { color: var(--vscode-errorForeground, #f48771); }
.log-system { color: var(--dbg-dim); font-style: italic; }
.log-eval-in { color: var(--vscode-textLink-foreground, #68aef8); }
.log-eval-out { color: var(--vscode-debugTokenExpression-string, #89d185); }
.log-link {
  color: var(--vscode-textLink-foreground, #68aef8);
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
}
.repl-bar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  height: 34px;
  padding: 0 12px;
  border-top: 1px solid var(--dbg-border);
  background: var(--dbg-surface);
}
.repl-prompt {
  font-family: var(--vscode-editor-font-family, monospace);
  font-weight: 700;
  color: var(--dbg-accent);
  font-size: 13px;
}
.repl-bar input {
  flex: 1;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  font-family: var(--vscode-editor-font-family, monospace);
  font-size: 12px;
  padding: 0;
}
.repl-bar input:focus {
  outline: none;
  background: transparent;
  box-shadow: none;
}
</style>
</head>
<body>
  <header class="toolbar">
    <div class="actions">
      <button class="tool-btn" data-action="restart" title="重新调试 (Rerun)">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M12.5 6.5A4.8 4.8 0 1 0 12.1 10.6" stroke="#57C278" stroke-width="1.5" stroke-linecap="round"/><path d="M12.8 3.2V6.7H9.3" stroke="#57C278" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
      <button class="tool-btn" data-action="stop" title="停止 (Stop)">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><rect x="3" y="3" width="10" height="10" rx="2" fill="#E85D68"/></svg>
      </button>
      <span class="sep"></span>
      <button class="tool-btn" data-action="continue" title="继续运行 (Resume F9)">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M3.5 3v10M6.5 3.2 13 8l-6.5 4.8V3.2Z" stroke="#57C278" fill="#57C278" stroke-width="1.3" stroke-linejoin="round"/></svg>
      </button>
      <button class="tool-btn" data-action="pause" title="暂停 (Pause)">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><rect x="4" y="3" width="2.6" height="10" rx="0.9" fill="currentColor"/><rect x="9.4" y="3" width="2.6" height="10" rx="0.9" fill="currentColor"/></svg>
      </button>
      <button class="tool-btn" data-action="next" title="单步跳过 (Step Over)">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M3 10a5 5 0 0 1 9.5-2" stroke="#5BA8FF" stroke-width="1.5" stroke-linecap="round"/><path d="M12.8 4.8V8.2H9.4" stroke="#5BA8FF" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="8" cy="12.5" r="1.4" fill="currentColor"/></svg>
      </button>
      <button class="tool-btn" data-action="stepIn" title="单步进入 (Step Into)">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M8 2.5v8M5 7.8 8 10.8l3-3" stroke="#5BA8FF" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="8" cy="13.2" r="1.3" fill="currentColor"/></svg>
      </button>
      <button class="tool-btn" data-action="stepOut" title="单步跳出 (Step Out)">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M8 10.5v-8M5 5.3 8 2.3l3 3" stroke="#5BA8FF" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="8" cy="13.2" r="1.3" fill="currentColor"/></svg>
      </button>
      <span class="sep"></span>
      <button class="tool-btn" data-action="viewBreakpoints" title="查看所有断点">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><circle cx="6.5" cy="6.5" r="3.2" fill="#E85D68"/><circle cx="10.5" cy="10.5" r="2.8" fill="#E85D68" fill-opacity="0.55"/></svg>
      </button>
      <button class="tool-btn" id="muteBtn" data-action="muteBreakpoints" title="静音/取消静音断点">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="3.5" stroke="currentColor" stroke-width="1.4"/><path d="M3 13 13 3" stroke="#E85D68" stroke-width="1.5" stroke-linecap="round"/></svg>
      </button>
      <button class="tool-btn" data-action="refresh" title="刷新">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M13 8a5 5 0 1 1-1.3-3.4M13 2.8v2.8h-2.8" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
    </div>

    <span class="sep"></span>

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
          <span class="subhead-label">线程</span>
          <select id="threads" aria-label="线程"></select>
        </div>
        <div id="frames" class="frames"></div>
      </section>
      <div id="splitHandle" class="split-handle" title="拖动调整宽度"></div>
      <section class="pane-right">
        <form id="watchForm" class="eval-bar">
          <input id="expression" placeholder="输入表达式求值或添加监视（支持 ↑/↓ 历史）" aria-label="监视表达式">
          <button type="button" id="evalOnceBtn" class="small-btn">求值</button>
          <button type="submit" class="small-btn accent">＋ 监视</button>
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
            else if (message.action === "pause") {
              await vscode.commands.executeCommand(DEBUG_ACTION_COMMANDS.pause);
            } else if (
              ["continue", "next", "stepIn", "stepOut"].includes(
                message.action,
              )
            ) {
              const state = this.tracker.getState(session.id);
              const targetThreadId = state?.threadId;
              const activeItem = vscode.debug.activeStackItem;
              const useNativeCommand =
                activeItem?.session.id === session.id &&
                (targetThreadId === undefined ||
                  activeItem.threadId === targetThreadId);
              if (useNativeCommand) {
                await vscode.commands.executeCommand(
                  DEBUG_ACTION_COMMANDS[message.action],
                );
              } else {
                const response = await session.customRequest(message.action, {
                  threadId: targetThreadId,
                });
                if (message.action === "continue") {
                  this.handleSessionTransition(
                    session,
                    this.tracker.onContinueCompleted(
                      session.id,
                      targetThreadId,
                      response?.allThreadsContinued !== false,
                    ),
                  );
                } else {
                  this.handleSessionTransition(
                    session,
                    this.tracker.onStepCompleted(session.id, targetThreadId),
                  );
                }
              }
            }
            return;
          }

          if (!session) throw new Error("请先启动调试");

          if (message.type === "thread") {
            this.tracker.selectThread(session.id, Number(message.id));
            await this.refresh();
          }
          if (message.type === "frame") {
            this.tracker.selectFrame(session.id, Number(message.id));
            await this.refresh();
            if (message.source) {
              await this.openSource(message.source, Number(message.line || 1));
            }
          }
          if (message.type === "variables") {
            const state = this.tracker.getState(session.id);
            if (!state?.paused || state.ended) return;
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
            const state = this.tracker.getState(session.id);
            const r = await session.customRequest("evaluate", {
              expression: expr,
              frameId: state?.frameId,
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
    const activeItem = vscode.debug.activeStackItem;
    if (activeItem instanceof vscode.DebugStackFrame) {
      this.tracker.setActiveStackFrame(
        activeItem.session.id,
        activeItem.threadId,
        activeItem.frameId,
      );
    }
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
    const state = this.tracker.getState(session?.id);
    const active = !!session && !state?.ended;
    const paused = active && !!state?.paused;
    this.displayedSessionId = active ? session.id : undefined;

    const currentSessionKey = active ? session.id : "";
    const shouldSendLogs = forceSyncLogs || this.syncedLogsSessionId !== currentSessionKey;
    const logs = shouldSendLogs
      ? active
        ? this.consoleLogs.get(session.id) || []
        : []
      : undefined;

    if (!active || !paused) {
      if (shouldSendLogs) this.syncedLogsSessionId = currentSessionKey;
      this.view.webview.postMessage({
        type: "state",
        generation,
        active,
        name: active ? session.name : "",
        paused: false,
        muted: this.muted,
        switchTab,
        threads: [],
        frames: [],
        scopes: [],
        watches: [],
        ...(logs !== undefined ? { logs } : {}),
        message: active
          ? "程序正在运行中；命中断点或点击暂停后在此查看线程、调用栈和变量，也可切换到「控制台」查看输出。"
          : "未启动调试。点击顶部或入口左侧的调试按钮启动会话。",
      });
      return;
    }

    try {
      const threads = (await session.customRequest("threads")).threads || [];
      const currentState = this.tracker.getState(session.id);
      if (generation !== this.generation || !currentState?.paused || currentState.ended) {
        return;
      }
      const threadId = threads.some((t: any) => t.id === currentState.threadId)
        ? currentState.threadId
        : threads[0]?.id;
      const frames =
        threadId !== undefined
          ? (
              await session.customRequest("stackTrace", {
                threadId,
                startFrame: 0,
                levels: 100,
              })
            ).stackFrames || []
          : [];
      const frameId = frames.some((f: any) => f.id === currentState.frameId)
        ? currentState.frameId
        : frames[0]?.id;
      this.tracker.syncResolvedSelection(session.id, threadId, frameId);
      const scopes =
        frameId !== undefined
          ? (await session.customRequest("scopes", { frameId })).scopes || []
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
              frameId,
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
      const latest = this.tracker.getState(session.id);
      if (
        generation === this.generation &&
        latest?.paused &&
        !latest.ended &&
        vscode.debug.activeDebugSession?.id === session.id
      ) {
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
          threadId,
          frames,
          frameId,
          scopes: loaded,
          watches,
          ...(logs !== undefined ? { logs } : {}),
        });
      }
    } catch (error: any) {
      if (generation !== this.generation) return;
      const latest = this.tracker.getState(session.id);
      if (
        vscode.debug.activeDebugSession?.id !== session.id ||
        !latest?.paused ||
        latest.ended
      ) {
        void this.refresh();
        return;
      }
      if (
        isNotSuspendedError(error) &&
        !(vscode.debug.activeStackItem instanceof vscode.DebugStackFrame)
      ) {
        this.tracker.markRunning(session.id);
        void this.refresh();
        return;
      }
      this.view.webview.postMessage({
        type: "error",
        message: error.message,
      });
    }
  }

  dispose(): void {
    this.clearStepTimer();
    this.clearPendingBatch();
    this.clearViewDisposables();
    this.disposables.forEach((d) => d.dispose());
    this.consoleLogs.clear();
    this.consoleChars.clear();
    this.activeSessionIds.clear();
    this.syncedLogsSessionId = undefined;
  }
}
