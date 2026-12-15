import * as crypto from 'crypto';
import * as vscode from 'vscode';

/** 生成密码学安全的一次性 nonce，供 CSP 放行唯一的脚本标签 */
export function getNonce(): string {
  return crypto.randomBytes(16).toString('base64url');
}

/**
 * 生成 Webview 的 HTML 骨架。
 * 三栏结构全部由固定 DOM 承载，前端只更新可变区域，
 * 避免整页重排导致的渲染开销。
 *
 * placement 标明页面的展示位置：底部面板中的页面会带上 in-panel 标记，
 * 样式据此跟随面板背景，并在宽度不足时改为纵向堆叠。
 */
export function buildHtml(
  webview: vscode.Webview,
  extensionUri: vscode.Uri,
  nonce: string,
  placement: 'editor' | 'panel' = 'editor',
): string {
  const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'style.css'));
  const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'dist', 'webview', 'main.js'));

  const csp = [
    "default-src 'none'",
    `style-src ${webview.cspSource}`,
    `script-src 'nonce-${nonce}'`,
    `img-src ${webview.cspSource} data:`,
  ].join('; ');
  const bodyClass = placement === 'panel' ? ' class="in-panel"' : '';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<link rel="stylesheet" href="${styleUri}" />
<title>Git Log</title>
</head>
<body${bodyClass}>
<div id="app">
  <aside class="pane sidebar" id="sidebar">
    <div class="pane-head">
      <span>Branches</span>
      <span class="toolbar">
        <button class="icon-btn" data-git="refresh" title="刷新">⟳</button>
        <button class="icon-btn" data-git="fetch" title="Fetch">⇣</button>
        <button class="icon-btn" data-git="pull" title="Pull">↓</button>
        <button class="icon-btn" data-git="push" title="Push">↑</button>
      </span>
    </div>
    <div id="branch-tree" class="scroll"></div>
  </aside>
  <div class="splitter" data-gutter="left" title="拖动调整宽度"></div>

  <section class="pane log">
    <div class="pane-head log-head">
      <span id="log-title" class="log-title">HEAD</span>
      <span class="head-right">
        <span id="status" class="hint"></span>
        <button id="refresh" class="icon-btn" title="刷新">⟳</button>
      </span>
    </div>
    <div id="log-viewport" class="scroll">
      <div id="log-spacer"></div>
      <div id="log-rows"></div>
    </div>
  </section>
  <div class="splitter" data-gutter="right" title="拖动调整宽度"></div>

  <aside class="pane details" id="details">
    <div class="pane-head"><span id="commit-summary" class="log-title">未选择提交</span></div>
    <div id="file-tree" class="scroll"></div>
  </aside>
</div>
<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}
