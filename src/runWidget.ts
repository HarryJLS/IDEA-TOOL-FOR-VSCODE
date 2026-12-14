import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import { ConfigStore } from "./store";
import { Launcher } from "./launcher";
import { RunConfig } from "./model";

/** A persistent run toolbar; editor title contributions cannot show dynamic labels. */
export class RunWidget implements vscode.WebviewViewProvider, vscode.Disposable {
  private view?: vscode.WebviewView;
  private viewDisposables: vscode.Disposable[] = [];

  constructor(
    private context: vscode.ExtensionContext,
    private store: ConfigStore,
    private launcher: Launcher,
    private currentFile: () => boolean,
    private toolbarConfig: () => RunConfig | undefined,
  ) {}

  private clearViewDisposables(): void {
    for (const d of this.viewDisposables) d.dispose();
    this.viewDisposables = [];
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.clearViewDisposables();
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "media")],
    };
    const nonce = randomBytes(16).toString("hex");
    const script = view.webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "media", "runWidget.js"));
    view.webview.html = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<style nonce="${nonce}">
*{box-sizing:border-box}body{margin:0;padding:8px;font:var(--vscode-font-size) var(--vscode-font-family);color:var(--vscode-foreground);background:var(--vscode-sideBar-background)}
button{font:inherit;color:inherit;background:transparent;border:0;border-radius:5px;cursor:pointer;height:30px;padding:4px 7px}button:disabled{opacity:.4;cursor:default}button:hover:not(:disabled){background:var(--vscode-toolbar-hoverBackground)}button:focus-visible{outline:1px solid var(--vscode-focusBorder)}
.bar{display:flex;gap:3px;align-items:center}.chooser{flex:1;min-width:0;display:flex;align-items:center;gap:7px;background:var(--vscode-input-background)}.name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left}.green{color:#59a869;font-size:21px}.red{color:var(--vscode-errorForeground)}
.menu{margin-top:6px;border:1px solid var(--vscode-panel-border);border-radius:6px;padding:4px;background:var(--vscode-menu-background,var(--vscode-sideBar-background))}.hidden{display:none}.row{display:flex;align-items:center;border-radius:4px;gap:2px}.row.active{background:var(--vscode-list-activeSelectionBackground);color:var(--vscode-list-activeSelectionForeground)}.row .select{flex:1;min-width:0;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.action{flex:none}.sep{height:1px;background:var(--vscode-panel-border);margin:5px}.full{width:100%;text-align:left}.hint{color:var(--vscode-descriptionForeground);font-size:11px;margin-top:8px}#error{color:var(--vscode-errorForeground);white-space:pre-wrap;margin-top:6px}
svg{width:18px;height:18px;vertical-align:middle;fill:none;stroke:currentColor;stroke-width:1.5;stroke-linejoin:round;stroke-linecap:round}
</style></head><body>
<div class="bar"><button id="build" class="green" title="编译项目" aria-label="编译项目"></button><button id="chooser" class="chooser" aria-expanded="false" aria-controls="menu" title="选择启动配置"><span id="icon">◉</span><span id="name" class="name">当前文件</span><span>⌄</span></button><button id="run" class="green" title="运行" aria-label="运行"></button><button id="debug" class="green" title="调试" aria-label="调试"></button><button id="stop" class="red" title="停止 / 终止进程" aria-label="停止 / 终止进程" disabled>■</button><button id="more" title="更多操作" aria-label="更多操作">⋮</button></div>
<div id="menu" class="menu hidden"></div><div class="hint">点击锤子编译，或选择配置直接运行。</div><div id="error" role="alert"></div>
<script nonce="${nonce}" src="${script}"></script></body></html>`;
    this.viewDisposables.push(
      view.webview.onDidReceiveMessage(async (message) => {
        if (!message || typeof message !== "object") return;
        try {
          if (message.type === "ready") this.update();
          else if (message.type === "action" && typeof message.id === "string" && ["select", "run", "debug", "edit", "rerun", "stop"].includes(message.action)) {
            await vscode.commands.executeCommand("starttool.configAction", message.id, message.action);
          } else if (message.type === "build") await vscode.commands.executeCommand("starttool.buildProject");
          else if (message.type === "sync") await vscode.commands.executeCommand("starttool.syncDependencies");
          else if (message.type === "openBuild") await vscode.commands.executeCommand("starttool.openBuildView");
          else if (message.type === "open") await vscode.commands.executeCommand("starttool.open");
          else if (message.type === "stop") await vscode.commands.executeCommand("starttool.stop");
          else if (message.type === "discover") await vscode.commands.executeCommand("starttool.discover");
        } catch (error: any) {
          void view.webview.postMessage({ type: "error", message: error.message });
        }
      }),
      view.onDidChangeVisibility(() => { if (view.visible) this.update(); }),
      view.onDidDispose(() => {
        if (this.view === view) {
          this.view = undefined;
          this.clearViewDisposables();
        }
      }),
    );
    this.update();
  }

  update(): void {
    if (!this.view?.visible) return;
    const current = this.toolbarConfig();
    const runningIds = this.launcher.runningIds();
    if (this.currentFile() && current && this.launcher.running(current.id)) runningIds.push("__file");
    void this.view.webview.postMessage({
      type: "state",
      configs: this.store.configs.map(({ id, name, kind, framework }) => ({ id, name, kind, framework })),
      selected: this.currentFile() || !this.store.current() ? "__file" : this.store.selected,
      runningIds,
      parallelIds: [...this.store.configs.filter((c) => c.allowParallel).map((c) => c.id), ...(this.currentFile() && current?.allowParallel ? ["__file"] : [])],
      runningCount: this.launcher.runningCount(),
      stopTarget: current && this.launcher.running(current.id) ? current.name : undefined,
    });
  }

  dispose(): void {
    this.clearViewDisposables();
    this.view = undefined;
  }
}
