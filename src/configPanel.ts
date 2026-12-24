import * as vscode from "vscode";
import { randomBytes, randomUUID } from "node:crypto";
import { ConfigStore } from "./store";
import { RunConfig } from "./model";
import { Launcher } from "./launcher";
import {
  clearToolchainProbeCache,
  probeToolchain,
  resolveToolchain,
  scanToolchains,
  toolchainKind,
  ToolchainPaths,
  TOOLCHAIN_KINDS,
} from "./toolchains";
import { discoverIdeaJavaToolchains } from "./javaSdk";
import {
  clearIdeaSdkCache,
  readAllIdeaRegisteredSdks,
  readProjectSdks,
} from "./ideaSdk";

export class ConfigPanel implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private panelDisposables: vscode.Disposable[] = [];
  private pendingUpdate = false;
  private pendingForce = false;
  private suppressUpdate = false;
  private scanGeneration = 0;
  private toolchainSaveQueue: Promise<void> = Promise.resolve();

  constructor(
    private context: vscode.ExtensionContext,
    private store: ConfigStore,
    private launcher: Launcher,
    private run: (c: RunConfig, debug: boolean) => Promise<void>,
    private rerun: (c: RunConfig) => Promise<void>,
    private stop: (c?: RunConfig) => Promise<void>,
    private discover: () => Promise<void>,
    private changed: () => void,
  ) {}

  open(): void {
    if (this.panel) {
      this.panel.reveal();
      this.update();
      void this.refreshToolchains();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      "starttool.config",
      "IDEA 运行/调试配置",
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: false,
        localResourceRoots: [
          vscode.Uri.joinPath(this.context.extensionUri, "media"),
        ],
      },
    );
    this.panel = panel;
    const nonce = randomBytes(16).toString("hex");
    const script = panel.webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "media", "config.js"),
    );

    panel.webview.html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<style nonce="${nonce}">
:root {
  --cfg-border: var(--vscode-panel-border, rgba(255, 255, 255, 0.09));
  --cfg-border-soft: rgba(255, 255, 255, 0.08);
  --cfg-surface-bar: rgba(20, 24, 34, 0.48);
  --cfg-surface-side: rgba(16, 20, 30, 0.36);
  --cfg-surface-card: rgba(18, 22, 32, 0.44);
  --cfg-surface-input: rgba(10, 13, 20, 0.46);
  --cfg-surface-input-focus: rgba(10, 13, 20, 0.68);
  --cfg-fg: var(--vscode-foreground, #d4d8e0);
  --cfg-dim: var(--vscode-descriptionForeground, #8f96a3);
  --cfg-hover: var(--vscode-list-hoverBackground, rgba(255, 255, 255, 0.06));
  --cfg-accent: var(--vscode-focusBorder, #4b8bff);
  --cfg-sel-bg: rgba(53, 116, 240, 0.28);
  --cfg-sel-fg: #f4f8ff;
}
body.vscode-light {
  --cfg-border-soft: rgba(15, 23, 42, 0.09);
  --cfg-surface-bar: rgba(248, 250, 252, 0.85);
  --cfg-surface-side: rgba(241, 245, 249, 0.78);
  --cfg-surface-card: rgba(255, 255, 255, 0.82);
  --cfg-surface-input: #ffffff;
  --cfg-surface-input-focus: #ffffff;
  --cfg-sel-bg: rgba(53, 116, 240, 0.14);
  --cfg-sel-fg: #0f254a;
}
* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; padding: 0; }
body {
  display: flex;
  flex-direction: column;
  font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  font-size: 12.5px;
  color: var(--cfg-fg);
  background: var(--vscode-editor-background);
  overflow: hidden;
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
::-webkit-scrollbar { width: 7px; height: 7px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb { background: rgba(140, 150, 168, 0.24); border-radius: 4px; }
::-webkit-scrollbar-thumb:hover { background: rgba(140, 150, 168, 0.42); }

/* --- Top IDEA / openidea RunWidget Bar --- */
.top-bar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 16px;
  background: var(--cfg-surface-bar);
  border-bottom: 1px solid var(--cfg-border);
  height: 46px;
  backdrop-filter: blur(10px);
}
.run-widget {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.chooser-wrap {
  position: relative;
}
.chooser-btn {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 30px;
  min-width: 220px;
  max-width: 340px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid var(--cfg-border-soft);
  background: var(--cfg-surface-input);
  color: var(--cfg-fg);
  font: inherit;
  cursor: pointer;
  transition: background-color 0.14s ease, border-color 0.14s ease;
}
.chooser-btn:hover {
  background: var(--cfg-hover);
  border-color: rgba(255, 255, 255, 0.16);
}
.chooser-icon-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
}
.status-dot {
  position: absolute;
  top: -2px;
  right: -2px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #57c278;
  box-shadow: 0 0 0 1.5px var(--vscode-editor-background, #1e1f22);
}
.chooser-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
  font-weight: 500;
}
.chooser-chevron {
  flex: none;
  opacity: 0.65;
  font-size: 11px;
}
.chooser-menu, .popup-menu {
  position: absolute;
  top: calc(100% + 5px);
  left: 0;
  z-index: 40;
  min-width: 270px;
  max-width: 420px;
  max-height: 360px;
  overflow: auto;
  padding: 5px;
  border-radius: 9px;
  border: 1px solid var(--vscode-menu-border, rgba(255, 255, 255, 0.12));
  background: var(--vscode-menu-background, #23262e);
  color: var(--vscode-menu-foreground, var(--cfg-fg));
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45), 0 0 0 1px rgba(255, 255, 255, 0.04) inset;
  backdrop-filter: blur(14px);
}
.popup-menu.right {
  left: auto;
  right: 0;
  min-width: 250px;
}
.hidden { display: none !important; }
.menu-section {
  padding: 6px 9px 4px;
  font-size: 10px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--cfg-dim);
}
.menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 9px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  text-align: left;
  transition: background-color 0.1s ease, color 0.1s ease;
}
.menu-item:hover {
  background: var(--vscode-menu-selectionBackground, var(--cfg-sel-bg));
  color: var(--vscode-menu-selectionForeground, var(--cfg-sel-fg));
}
.menu-item.active {
  background: var(--cfg-sel-bg);
  color: var(--cfg-sel-fg);
  font-weight: 500;
}
.menu-sep {
  height: 1px;
  margin: 4px 6px;
  background: var(--vscode-menu-separatorBackground, var(--cfg-border-soft));
}
.menu-check {
  width: 14px;
  text-align: center;
  flex: none;
  color: #57c278;
  font-weight: 700;
}

.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 30px;
  min-width: 30px;
  padding: 0 8px;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: var(--cfg-fg);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.12s ease, border-color 0.12s ease, transform 0.1s ease;
}
.icon-btn:hover:not(:disabled) {
  background: var(--cfg-hover);
  border-color: var(--cfg-border-soft);
}
.icon-btn:active:not(:disabled) {
  transform: scale(0.95);
}
.icon-btn:disabled {
  opacity: 0.32;
  cursor: default;
}
.icon-btn.filled-run {
  background: rgba(61, 139, 77, 0.88);
  border-color: rgba(111, 214, 136, 0.3);
  color: #fff;
}
.icon-btn.filled-run:hover:not(:disabled) {
  background: #367d45;
}
.icon-btn.filled-stop {
  background: rgba(217, 70, 70, 0.85);
  border-color: rgba(255, 138, 138, 0.25);
  color: #fff;
  position: relative;
}
.icon-btn.filled-stop:hover:not(:disabled) {
  background: #c53b3b;
}
.icon-btn.filled-stop:disabled {
  background: rgba(217, 70, 70, 0.18);
  border-color: rgba(217, 70, 70, 0.22);
  color: rgba(244, 130, 130, 0.7);
  opacity: 0.7;
}
.stop-badge {
  font-size: 10px;
  font-weight: 700;
  padding: 0 5px;
  border-radius: 8px;
  background: rgba(0, 0, 0, 0.32);
}
.top-spacer { flex: 1; }
.top-discover-btn {
  height: 28px;
  padding: 0 10px;
  background: rgba(255, 255, 255, 0.05);
  border: 1px solid var(--cfg-border-soft);
  font-size: 12px;
  font-weight: 500;
}
.top-discover-btn:hover:not(:disabled) {
  background: var(--cfg-hover);
  border-color: rgba(255, 255, 255, 0.16);
}
.top-meta {
  display: inline-flex;
  align-items: center;
  height: 24px;
  padding: 0 9px;
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.05);
  border: 1px solid var(--cfg-border-soft);
  font-size: 11px;
  font-weight: 500;
  color: var(--cfg-dim);
  white-space: nowrap;
}

/* --- Main Split Body (IDEA EditConfigsDialog) --- */
.workspace {
  flex: 1;
  min-height: 0;
  display: flex;
}
.sidebar {
  width: 276px;
  min-width: 210px;
  max-width: 40%;
  display: flex;
  flex-direction: column;
  border-right: 1px solid var(--cfg-border);
  background: var(--cfg-surface-side);
  backdrop-filter: blur(8px);
}
.sidebar-toolbar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 3px;
  height: 38px;
  padding: 0 10px;
  border-bottom: 1px solid var(--cfg-border-soft);
  position: relative;
}
.sidebar-toolbar-title {
  margin-right: auto;
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--cfg-dim);
}
.sidebar-toolbar .icon-btn {
  width: 26px;
  min-width: 26px;
  height: 26px;
  padding: 0;
  border-radius: 6px;
}
.sidebar-search {
  flex: none;
  padding: 8px 10px;
  border-bottom: 1px solid var(--cfg-border-soft);
}
.sidebar-search input {
  height: 28px;
  font-size: 12px;
  border-radius: 7px;
}
.tree {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 6px 8px 12px;
}
.tree-group {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 6px 8px;
  margin-top: 4px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--cfg-dim);
  font: inherit;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.03em;
  cursor: pointer;
  text-align: left;
  transition: background-color 0.12s ease, color 0.12s ease;
}
.tree-group:first-child { margin-top: 0; }
.tree-group:hover {
  background: var(--cfg-hover);
  color: var(--cfg-fg);
}
.tree-item {
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 30px;
  padding: 0 10px 0 20px;
  margin: 1px 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--cfg-fg);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  text-align: left;
  transition: background-color 0.1s ease;
}
.tree-item:hover {
  background: var(--cfg-hover);
}
.tree-item.selected {
  background: var(--cfg-sel-bg);
  color: var(--cfg-sel-fg);
  font-weight: 500;
  box-shadow: inset 0 0 0 1px rgba(92, 155, 255, 0.42);
}
.tree-item.selected::before {
  content: "";
  position: absolute;
  left: 0;
  top: 5px;
  bottom: 5px;
  width: 3px;
  border-radius: 0 2px 2px 0;
  background: var(--cfg-accent);
}
.tree-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tree-sub {
  font-size: 10.5px;
  color: var(--cfg-dim);
  max-width: 84px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tree-item.selected .tree-sub {
  color: var(--cfg-sel-fg);
  opacity: 0.8;
}
.tree-empty {
  padding: 24px 14px;
  font-size: 12px;
  color: var(--cfg-dim);
  line-height: 1.65;
  text-align: center;
}

/* --- Right Form Pane (IDEA ConfigForm) --- */
.detail {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.form-scroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 18px 24px 28px;
}
.form-inner {
  max-width: 860px;
  margin: 0 auto;
}
.form-header {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 14px;
  margin-bottom: 14px;
  border-radius: 10px;
  background: var(--cfg-surface-card);
  border: 1px solid var(--cfg-border-soft);
  backdrop-filter: blur(10px);
}
.form-header .name-input {
  flex: 1;
  height: 32px;
  font-size: 14px;
  font-weight: 600;
  letter-spacing: 0.005em;
}
.modify-wrap {
  position: relative;
  flex: none;
}
.link-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--cfg-border-soft);
  border-radius: 6px;
  background: rgba(75, 139, 255, 0.1);
  color: var(--vscode-textLink-foreground, #76b4ff);
  font: inherit;
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 0.12s ease, border-color 0.12s ease;
}
.link-btn:hover {
  background: rgba(75, 139, 255, 0.2);
  border-color: rgba(75, 139, 255, 0.35);
}
.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: -4px 0 14px;
}
.chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border-radius: 12px;
  font-size: 11px;
  font-weight: 500;
  background: rgba(75, 139, 255, 0.18);
  border: 1px solid rgba(75, 139, 255, 0.38);
  color: var(--cfg-fg);
}
.chip button {
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  padding: 0 2px;
  font-size: 12px;
  opacity: 0.8;
}
.chip button:hover { opacity: 1; }

.form-card {
  padding: 14px 16px 16px;
  margin-bottom: 14px;
  border-radius: 10px;
  background: var(--cfg-surface-card);
  border: 1px solid var(--cfg-border-soft);
  backdrop-filter: blur(10px);
}

.section-title {
  margin: 0 0 12px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--cfg-border-soft);
  font-size: 11.5px;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--cfg-dim);
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.section-title .link-btn {
  height: 24px;
  padding: 0 8px;
  font-size: 11px;
  text-transform: none;
  letter-spacing: 0;
}
.fields {
  display: grid;
  grid-template-columns: 144px minmax(0, 1fr);
  gap: 11px 16px;
  align-items: start;
}
.field-label {
  padding-top: 7px;
  font-size: 12px;
  font-weight: 500;
  color: var(--cfg-dim);
}
.field-ctrl {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}
.inline-row {
  display: flex;
  gap: 8px;
  align-items: center;
}
.inline-row > * { flex: 1; min-width: 0; }
.inline-row > .shrink { flex: none; }
.framework-select {
  width: 156px;
}

input, select, textarea {
  width: 100%;
  min-width: 0;
  height: 30px;
  padding: 0 10px;
  border-radius: 6px;
  border: 1px solid var(--vscode-input-border, var(--cfg-border-soft));
  background: var(--cfg-surface-input);
  color: var(--vscode-input-foreground, var(--cfg-fg));
  font: inherit;
  font-size: 12.5px;
  outline: none;
  transition: border-color 0.14s ease, background-color 0.14s ease, box-shadow 0.14s ease;
}
select {
  cursor: pointer;
}
select option {
  background: var(--vscode-dropdown-background, #23262e);
  color: var(--vscode-dropdown-foreground, var(--cfg-fg));
}
input::placeholder, textarea::placeholder {
  color: var(--cfg-dim);
  opacity: 0.72;
}
input:focus, select:focus, textarea:focus {
  border-color: var(--cfg-accent);
  background: var(--cfg-surface-input-focus);
  box-shadow: 0 0 0 2px rgba(75, 139, 255, 0.18);
}
textarea {
  height: auto;
  min-height: 92px;
  padding: 8px 10px;
  font-family: var(--vscode-editor-font-family, monospace);
  font-size: 12px;
  line-height: 1.5;
  resize: vertical;
}
.hint {
  font-size: 11px;
  color: var(--cfg-dim);
  opacity: 0.85;
  line-height: 1.45;
}

/* --- Env Vars Table --- */
.env-table {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.env-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.45fr) 28px;
  gap: 8px;
  align-items: center;
}
.env-row input {
  font-family: var(--vscode-editor-font-family, monospace);
  font-size: 12px;
}
.env-row .icon-btn {
  width: 28px;
  min-width: 28px;
  height: 28px;
  padding: 0;
  color: var(--cfg-dim);
}
.env-row .icon-btn:hover {
  color: #f4707e;
  background: rgba(244, 112, 126, 0.14);
  border-color: rgba(244, 112, 126, 0.25);
}
.env-actions {
  display: flex;
  gap: 8px;
  align-items: center;
  margin-top: 8px;
}
.env-quick {
  flex: 1;
  font-family: var(--vscode-editor-font-family, monospace);
  font-size: 12px;
}

/* --- Footer --- */
.footer {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  height: 50px;
  padding: 0 20px;
  border-top: 1px solid var(--cfg-border);
  background: var(--cfg-surface-bar);
  backdrop-filter: blur(10px);
}
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 30px;
  padding: 0 13px;
  border: 1px solid var(--cfg-border-soft);
  border-radius: 7px;
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  background: var(--vscode-button-secondaryBackground, rgba(255, 255, 255, 0.08));
  color: var(--vscode-button-secondaryForeground, var(--cfg-fg));
  transition: background-color 0.12s ease, border-color 0.12s ease, transform 0.1s ease;
}
.btn:hover:not(:disabled) {
  background: var(--vscode-button-secondaryHoverBackground, rgba(255, 255, 255, 0.14));
  border-color: rgba(255, 255, 255, 0.16);
}
.btn:active:not(:disabled) {
  transform: scale(0.97);
}
.btn.primary {
  background: var(--vscode-button-background, #3574f0);
  border-color: rgba(255, 255, 255, 0.14);
  color: var(--vscode-button-foreground, #ffffff);
  font-weight: 600;
  padding: 0 16px;
}
.btn.primary:hover:not(:disabled) {
  background: var(--vscode-button-hoverBackground, #2e66d6);
}
.btn:disabled {
  opacity: 0.38;
  cursor: default;
}
.source-path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  font-family: var(--vscode-editor-font-family, monospace);
  color: var(--cfg-dim);
  opacity: 0.8;
  padding: 0 8px;
}
.error-banner {
  margin-top: 12px;
  padding: 10px 14px;
  border-radius: 8px;
  background: rgba(224, 82, 82, 0.15);
  border: 1px solid rgba(232, 93, 104, 0.45);
  border-left: 3px solid #e85d68;
  color: #ffb8be;
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-wrap;
  backdrop-filter: blur(8px);
}
body.vscode-light .error-banner {
  background: rgba(220, 38, 38, 0.08);
  color: #991b1b;
}

/* Badge icons */
.lang-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: 5px;
  font-size: 9.5px;
  font-weight: 700;
  letter-spacing: -0.02em;
  flex: none;
  color: #fff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25), inset 0 1px 0 rgba(255, 255, 255, 0.22);
}
.b-java { background: linear-gradient(135deg, #ea7d44, #cc5622); }
.b-spring { background: linear-gradient(135deg, #5cb85c, #3d8e3d); }
.b-go { background: linear-gradient(135deg, #1cc0e8, #008eb3); }
.b-rust { background: linear-gradient(135deg, #e0563f, #b5321d); }
.b-python { background: linear-gradient(135deg, #4b8bbe, #2f618d); }
.b-ts { background: linear-gradient(135deg, #448ee0, #2563ab); }
.b-vue { background: linear-gradient(135deg, #4fc991, #32996a); }
.b-react { background: linear-gradient(135deg, #3fb4db, #1e82a8); }
.b-node { background: linear-gradient(135deg, #6cb359, #498539); }
.b-npm { background: linear-gradient(135deg, #df4b4a, #b32827); }
.b-shell { background: linear-gradient(135deg, #7c8594, #555d6b); }
.b-other { background: linear-gradient(135deg, #7c8391, #5a606d); }

@media (max-width: 720px) {
  .workspace { flex-direction: column; }
  .sidebar { width: 100%; max-width: none; height: 210px; border-right: 0; border-bottom: 1px solid var(--cfg-border); }
  .fields { grid-template-columns: 1fr; gap: 6px; }
  .field-label { padding-top: 4px; }
  .framework-select { width: 120px; }
}
</style>
</head>
<body>
  <!-- Top IDEA / openidea RunWidget Toolbar -->
  <header class="top-bar">
    <div class="run-widget">
      <div class="chooser-wrap">
        <button id="chooserBtn" type="button" class="chooser-btn" title="切换运行/调试配置">
          <span class="chooser-icon-wrap" id="chooserIcon"></span>
          <span class="chooser-label" id="chooserLabel">选择启动配置</span>
          <span class="chooser-chevron">▾</span>
        </button>
        <div id="chooserMenu" class="chooser-menu hidden" role="listbox"></div>
      </div>
      <button id="topRun" type="button" class="icon-btn" title="运行所选配置">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M13 7.13c.67.39.67 1.35 0 1.74L4.7 13.78c-.67.38-1.5-.1-1.5-.87V3.09c0-.77.83-1.25 1.5-.87L13 7.13Z" fill="#57C278"/></svg>
      </button>
      <button id="topRerun" type="button" class="icon-btn filled-run hidden" title="重新运行">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M12.5 6.5A4.8 4.8 0 1 0 12.1 10.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M12.8 3.2V6.7H9.3" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
      <button id="topDebug" type="button" class="icon-btn" title="调试所选配置">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M8 2.2c1.38 0 2.5 1.12 2.5 2.5v.3h-5v-.3c0-1.38 1.12-2.5 2.5-2.5Z" stroke="#57C278" stroke-width="1.3"/><rect x="4.5" y="5" width="7" height="8.5" rx="3.5" fill="#57C278" fill-opacity="0.2" stroke="#57C278" stroke-width="1.3"/><path d="M2 5.2 4.5 6.5M14 5.2 11.5 6.5M1.5 9.2H4.5M11.5 9.2H14.5M2.2 13 4.8 11.6M13.8 13 11.2 11.6" stroke="#57C278" stroke-width="1.3" stroke-linecap="round"/></svg>
      </button>
      <button id="topStop" type="button" class="icon-btn filled-stop" title="停止 / 终止进程" aria-label="停止 / 终止进程" disabled>
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none"><rect x="3" y="3" width="10" height="10" rx="2" fill="currentColor"/></svg>
        <span id="stopBadge" class="stop-badge hidden"></span>
      </button>
    </div>
    <div class="top-spacer"></div>
    <button id="topDiscover" type="button" class="icon-btn top-discover-btn" title="自动识别项目 Web / 服务启动入口">
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none"><circle cx="7" cy="7" r="4.8" stroke="currentColor" stroke-width="1.4"/><path d="m10.7 10.7 3.3 3.3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
      <span>识别项目入口</span>
    </button>
    <span id="status" class="top-meta"></span>
  </header>

  <!-- Split-Pane IDEA Edit Configurations -->
  <div class="workspace">
    <aside class="sidebar">
      <div class="sidebar-toolbar">
        <span class="sidebar-toolbar-title">配置列表</span>
        <button id="addBtn" type="button" class="icon-btn" title="添加新配置" aria-label="添加新配置">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M8 3.2v9.6M3.2 8h9.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
        </button>
        <button id="delBtn" type="button" class="icon-btn" title="删除所选配置" aria-label="删除所选配置">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M3.5 8h9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
        </button>
        <button id="dupBtn" type="button" class="icon-btn" title="复制所选配置" aria-label="复制所选配置">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><rect x="5.2" y="5.2" width="7.8" height="7.8" rx="1.5" stroke="currentColor" stroke-width="1.3"/><path d="M10.8 5.2V3.8A1.3 1.3 0 0 0 9.5 2.5H3.8A1.3 1.3 0 0 0 2.5 3.8v5.7a1.3 1.3 0 0 0 1.3 1.3h1.4" stroke="currentColor" stroke-width="1.3"/></svg>
        </button>
        <div id="addMenu" class="popup-menu hidden" role="menu"></div>
      </div>
      <div class="sidebar-search">
        <input id="filterInput" type="search" placeholder="筛选配置...">
      </div>
      <div id="tree" class="tree" role="tree"></div>
    </aside>

    <section class="detail">
      <form id="form" class="form-scroll">
        <div class="form-inner">
        <div class="form-header">
          <span id="formIcon"></span>
          <input id="name" class="name-input" placeholder="配置名称" required>
          <div class="modify-wrap">
            <button id="modifyBtn" type="button" class="link-btn">修改选项 ▾</button>
            <div id="modifyMenu" class="popup-menu right hidden" role="menu"></div>
          </div>
        </div>
        <div id="chips" class="chips hidden"></div>

        <div class="form-card">
        <div class="section-title"><span>基本设置</span></div>
        <div class="fields">
          <div class="field-label">配置类型</div>
          <div class="field-ctrl">
            <div class="inline-row">
              <select id="kind">
                <option value="java">Java / Spring Boot</option>
                <option value="go">Go</option>
                <option value="rust">Rust / Cargo</option>
                <option value="python">Python / Web</option>
                <option value="typescript">TypeScript</option>
                <option value="npm">Vue / React / npm 脚本</option>
                <option value="node">Node.js</option>
                <option value="shell">Shell 自定义命令</option>
                <option value="unsupported">其他 IDEA 类型</option>
              </select>
              <select id="framework" class="shrink framework-select" title="框架标识">
                <option value="">自动 / 通用</option>
                <option value="spring-boot">Spring Boot</option>
                <option value="vue">Vue</option>
                <option value="nuxt">Nuxt</option>
                <option value="react">React</option>
                <option value="nextjs">Next.js</option>
                <option value="vite">Vite</option>
                <option value="nestjs">NestJS</option>
                <option value="typescript">TypeScript</option>
                <option value="fastapi">FastAPI</option>
                <option value="flask">Flask</option>
                <option value="django">Django</option>
                <option value="gin">Gin</option>
                <option value="axum">Axum</option>
                <option value="actix">Actix-web</option>
                <option value="rocket">Rocket</option>
              </select>
            </div>
          </div>

          <div class="field-label" data-row="root">所属工作区</div>
          <div class="field-ctrl" data-row="root"><select id="root"></select></div>

          <div class="field-label" data-kind="java,go,rust,python,node,typescript,npm" id="toolchainLabel">工具链 / 运行时版本</div>
          <div class="field-ctrl" data-kind="java,go,rust,python,node,typescript,npm">
            <div class="inline-row">
              <select id="toolchainPath"><option value="">项目 / 系统默认</option></select>
              <button id="refreshToolchains" type="button" class="btn shrink">刷新</button>
            </div>
            <div class="inline-row">
              <input id="toolchainCustomPath" placeholder="自定义安装目录或可执行文件的绝对路径（支持 ~）">
              <button id="addToolchain" type="button" class="btn shrink">加载并保存</button>
            </div>
            <span id="toolchainHint" class="hint">自动扫描系统安装与全局保存的自定义路径。</span>
          </div>

          <!-- Java specific -->
          <div class="field-label" data-kind="java">主类 (Main Class)</div>
          <div class="field-ctrl" data-kind="java"><input id="mainClass" placeholder="com.example.Application"></div>

          <div class="field-label" data-kind="java">模块 / 项目名</div>
          <div class="field-ctrl" data-kind="java"><input id="module" placeholder="留空自动解析"></div>

          <div class="field-label" data-kind="java">Active Profiles</div>
          <div class="field-ctrl" data-kind="java"><input id="activeProfiles" placeholder="dev,local（可选，自动附加 -Dspring.profiles.active）"></div>

          <!-- Go specific -->
          <div class="field-label" data-kind="go">运行方式</div>
          <div class="field-ctrl" data-kind="go">
            <select id="goKind">
              <option value="DIRECTORY">Directory（目录）</option>
              <option value="FILE">File（单个 .go 文件）</option>
              <option value="PACKAGE">Package（Go 包路径）</option>
            </select>
          </div>

          <!-- Rust specific -->
          <div class="field-label" data-kind="rust">Cargo Package</div>
          <div class="field-ctrl" data-kind="rust"><input id="package" placeholder="例如 web-api"></div>

          <div class="field-label" data-kind="rust">Cargo Bin</div>
          <div class="field-ctrl" data-kind="rust"><input id="bin" placeholder="例如 server"></div>

          <!-- Python specific -->
          <div class="field-label" data-kind="python">Python 模块 (-m)</div>
          <div class="field-ctrl" data-kind="python"><input id="pythonModule" placeholder="uvicorn / flask（留空则直接运行脚本文件）"></div>

          <div class="field-label" data-kind="typescript">自定义 TS 运行时</div>
          <div class="field-ctrl" data-kind="typescript"><input id="interpreter" placeholder="留空使用默认（npx tsx / bun）；可选填 bun / deno / ts-node 路径"></div>

          <!-- npm / Vue / React specific -->
          <div class="field-label" data-kind="npm">包管理器</div>
          <div class="field-ctrl" data-kind="npm">
            <select id="packageManager">
              <option value="npm">npm</option>
              <option value="pnpm">pnpm</option>
              <option value="yarn">yarn</option>
              <option value="bun">bun</option>
            </select>
          </div>

          <!-- Entry field -->
          <div class="field-label" data-kind="go,python,node,typescript,npm,shell,unsupported" id="entryLabel">启动入口</div>
          <div class="field-ctrl" data-kind="go,python,node,typescript,npm,shell,unsupported">
            <input id="entry" placeholder="dev / src/main.ts / app.py / .">
          </div>

          <!-- Command field for rust / shell -->
          <div class="field-label" data-kind="rust,shell" id="commandLabel">启动命令</div>
          <div class="field-ctrl" data-kind="rust,shell">
            <input id="command" placeholder="run --package app --bin app">
          </div>

          <!-- VM / Tool args -->
          <div class="field-label" data-kind="java,node,typescript,go" id="vmArgsLabel">JVM / 运行时参数</div>
          <div class="field-ctrl" data-kind="java,node,typescript,go">
            <input id="vmArgs" placeholder="-Xms256m -Xmx1g">
          </div>

          <!-- Program arguments -->
          <div class="field-label">程序参数</div>
          <div class="field-ctrl"><input id="args" placeholder="--port 8080"></div>

          <!-- Working Directory -->
          <div class="field-label">工作目录</div>
          <div class="field-ctrl">
            <input id="cwd" placeholder=".">
            <span class="hint">支持相对路径或 $PROJECT_DIR$</span>
          </div>
        </div>
        </div>

        <div class="form-card">
        <div class="section-title">
          <span>环境变量</span>
          <button id="addEnvBtn" type="button" class="link-btn">＋ 添加变量</button>
        </div>
        <div class="env-table" id="envRows"></div>
        <div class="env-actions">
          <input id="envQuick" class="env-quick" placeholder="快速粘贴：NODE_ENV=development;PORT=8080（按回车导入）">
        </div>
        </div>

        <div id="envFilesSection" class="form-card hidden">
          <div class="section-title"><span>.env 环境变量文件</span></div>
          <input id="envFiles" placeholder=".env, .env.local（多个文件用逗号分隔）">
        </div>

        <div id="debugSection" class="form-card hidden">
          <div class="section-title"><span>高级调试配置（JSON，可选覆盖原生调试器参数）</span></div>
          <textarea id="debugOptions" spellcheck="false" placeholder='{"stopOnEntry": true}'></textarea>
        </div>

        <div id="error" class="error-banner hidden" role="alert"></div>
        </div>
      </form>

      <footer class="footer">
        <button id="footerRun" type="button" class="btn">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M13 7.13c.67.39.67 1.35 0 1.74L4.7 13.78c-.67.38-1.5-.1-1.5-.87V3.09c0-.77.83-1.25 1.5-.87L13 7.13Z" fill="#57C278"/></svg>
          <span>运行</span>
        </button>
        <button id="footerDebug" type="button" class="btn">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M8 2.2c1.38 0 2.5 1.12 2.5 2.5v.3h-5v-.3c0-1.38 1.12-2.5 2.5-2.5Z" stroke="#57C278" stroke-width="1.3"/><rect x="4.5" y="5" width="7" height="8.5" rx="3.5" fill="#57C278" fill-opacity="0.2" stroke="#57C278" stroke-width="1.3"/><path d="M2 5.2 4.5 6.5M14 5.2 11.5 6.5M1.5 9.2H4.5M11.5 9.2H14.5M2.2 13 4.8 11.6M13.8 13 11.2 11.6" stroke="#57C278" stroke-width="1.3" stroke-linecap="round"/></svg>
          <span>调试</span>
        </button>
        <button id="footerStop" type="button" class="btn" title="停止 / 终止进程" disabled>
          <svg width="11" height="11" viewBox="0 0 16 16" fill="none"><rect x="3" y="3" width="10" height="10" rx="2" fill="#E85D68"/></svg>
          <span>停止</span>
        </button>
        <span id="source" class="source-path"></span>
        <button id="saveBtn" type="button" class="btn primary">保存配置</button>
      </footer>
    </section>
  </div>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;

    const clearPanelDisposables = () => {
      for (const d of this.panelDisposables) d.dispose();
      this.panelDisposables = [];
    };
    clearPanelDisposables();

    const addPanelDisposable = (d?: vscode.Disposable) => {
      if (d) this.panelDisposables.push(d);
    };

    addPanelDisposable(
      panel.onDidDispose(() => {
        if (this.panel === panel) {
          this.panel = undefined;
          this.pendingUpdate = false;
          this.pendingForce = false;
          clearPanelDisposables();
        }
      }),
    );

    addPanelDisposable(
      panel.onDidChangeViewState?.(() => {
        if (panel.visible && this.pendingUpdate) {
          const force = this.pendingForce;
          this.pendingUpdate = false;
          this.pendingForce = false;
          this.update(force);
        }
      }),
    );

    addPanelDisposable(
      panel.webview.onDidReceiveMessage(async (message) => {
        if (!message || typeof message !== "object") return;
        try {
          switch (message.type) {
            case "ready":
              this.update();
              await this.refreshToolchains(false);
              break;
            case "refreshToolchains":
              await this.refreshToolchains(true);
              break;
            case "addToolchain": {
              const kind = toolchainKind(message.kind);
              if (!kind || typeof message.path !== "string") throw new Error("无效的工具链类型或路径");
              const executable = await resolveToolchain(kind, message.path);
              await probeToolchain(kind, executable);
              const save = this.toolchainSaveQueue.catch(() => {}).then(async () => {
                const saved = this.savedToolchainPaths();
                saved[kind] = [...new Set([...(saved[kind] || []), executable])];
                await vscode.workspace.getConfiguration("starttool").update("toolchainPaths", saved, vscode.ConfigurationTarget.Global);
              });
              this.toolchainSaveQueue = save;
              await save;
              await this.refreshToolchains(false);
              panel.webview.postMessage({ type: "toolchainAdded", kind, path: executable });
              break;
            }
            case "select":
              if (message.config) await this.store.save(this.safeConfig(message.config), message.originalId);
              await this.store.select(String(message.id));
              this.notifyChangedAndForceUpdate();
              break;
            case "save": {
              const c = this.safeConfig(message.config);
              await this.store.save(c, message.originalId);
              this.notifyChangedAndForceUpdate();
              break;
            }
            case "delete": {
              await this.store.remove(String(message.id));
              this.notifyChangedAndForceUpdate();
              break;
            }
            case "run":
            case "debug": {
              const c = this.safeConfig(message.config);
              const saved = await this.store.save(c, message.originalId);
              this.suppressUpdate = true;
              try { this.changed(); } finally { this.suppressUpdate = false; }
              await this.run(saved, message.type === "debug");
              this.update(true);
              break;
            }
            case "rerun": {
              const c = this.safeConfig(message.config);
              const saved = await this.store.save(c, message.originalId);
              this.suppressUpdate = true;
              try { this.changed(); } finally { this.suppressUpdate = false; }
              await this.rerun(saved);
              this.update(true);
              break;
            }
            case "stop": {
              const c = this.store.current();
              if (c && this.launcher.running(c.id)) await this.stop(c);
              else await this.stop(undefined);
              this.update();
              break;
            }
            case "currentFile":
              await vscode.commands.executeCommand("starttool.configAction", "__file", "run");
              break;
            case "discover":
              await this.discover();
              break;
          }
        } catch (error: any) {
          panel.webview.postMessage({ type: "error", message: error.message });
        }
      }),
    );
  }

  private savedToolchainPaths(): ToolchainPaths {
    const raw = vscode.workspace.getConfiguration("starttool").inspect<ToolchainPaths>("toolchainPaths")?.globalValue;
    return Object.fromEntries(TOOLCHAIN_KINDS.map(kind => [kind,
      Array.isArray(raw?.[kind]) ? raw[kind]!.filter(value => typeof value === "string") : [],
    ]));
  }

  private async refreshToolchains(force = false): Promise<void> {
    const panel = this.panel;
    if (!panel) return;
    if (force) {
      clearToolchainProbeCache();
      clearIdeaSdkCache();
    }
    const generation = ++this.scanGeneration;
    panel.webview.postMessage({ type: "toolchains", loading: true });
    try {
      // Single read of JetBrains IDE registries shared by Java SDKs and non-Java candidates.
      const registeredTask = readAllIdeaRegisteredSdks();
      const extraCandidates = registeredTask.then((res) => res.candidates);
      const registeredJavaTask = registeredTask.then((res) =>
        discoverIdeaJavaToolchains(
          res.sdks
            .filter((s) => s.kind === "java")
            .map((s) => ({ name: s.name, home: s.home, version: s.version, source: s.source })),
        ),
      );
      const [system, registeredJava, projectSdks] = await Promise.all([
        scanToolchains(this.savedToolchainPaths(), {
          roots: this.store.roots,
          extraCandidates,
        }),
        registeredJavaTask,
        Promise.all(this.store.roots.map((root) => readProjectSdks(root))),
      ]);
      if (generation === this.scanGeneration && this.panel === panel) {
        panel.webview.postMessage({
          type: "toolchains",
          loading: false,
          items: [...registeredJava, ...system],
          projectSdks,
          javaProjects: projectSdks.map((p) => ({ root: p.root, ...p.java })),
        });
      }
    } catch (error) {
      if (generation === this.scanGeneration && this.panel === panel) {
        panel.webview.postMessage({ type: "toolchains", loading: false });
        panel.webview.postMessage({ type: "error", message: (error as Error).message });
      }
    }
  }

  private safeConfig(value: any): RunConfig {
    if (!value || !this.store.roots.includes(value.root))
      throw new Error("无效的工作区");
    return { ...value, configKey: value.id ? value.configKey : randomUUID() } as RunConfig;
  }

  private notifyChangedAndForceUpdate(): void {
    this.suppressUpdate = true;
    try {
      this.changed();
    } finally {
      this.suppressUpdate = false;
    }
    this.update(true);
  }

  update(force = false): void {
    if (!this.panel || this.suppressUpdate) return;
    if (this.panel.visible === false) {
      this.pendingUpdate = true;
      if (force) this.pendingForce = true;
      return;
    }
    this.panel.webview.postMessage({
      type: "state",
      configs: this.store.configs,
      selected: this.store.selected,
      roots: this.store.roots,
      warnings: this.store.warnings,
      runningIds: this.launcher.runningIds(),
      runningCount: this.launcher.runningCount(),
      stopTarget: this.store.current() && this.launcher.running(this.store.current()!.id) ? this.store.current()!.name : undefined,
      force,
    });
  }

  dispose(): void {
    for (const d of this.panelDisposables) d.dispose();
    this.panelDisposables = [];
    this.panel?.dispose();
  }
}
