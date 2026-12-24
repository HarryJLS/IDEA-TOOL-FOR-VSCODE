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
      <span class="pane-title">
        <svg class="pane-ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M5 3.25a1.75 1.75 0 1 1-1.5 1.73V9.5a2.5 2.5 0 0 0 2.5 2.5h2.02a1.75 1.75 0 1 1 0 1.2H6A3.7 3.7 0 0 1 2.3 9.5V4.98A1.75 1.75 0 0 1 5 3.25Zm6.25 1a1.75 1.75 0 1 1-1.08 3.13L8.4 9.15a1 1 0 0 1-.71.3H5.5v-1.2h1.94l1.64-1.64a1.75 1.75 0 0 1 2.17-2.36Z" fill="currentColor"/></svg>
        <span>Branches</span>
      </span>
      <span class="toolbar">
        <button class="icon-btn" data-git="refresh" title="刷新" aria-label="刷新">
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.35-3.42M13 2.5v2.9h-2.9" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
        <button class="icon-btn" data-git="fetch" title="Fetch" aria-label="Fetch">
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.5v7.2M5.2 7.2 8 10l2.8-2.8M3.2 12.6h9.6" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
        <button class="icon-btn" data-git="pull" title="Pull" aria-label="Pull">
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.5v10.2M4.8 9.5 8 12.7l3.2-3.2" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
        <button class="icon-btn" data-git="push" title="Push" aria-label="Push">
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 13.5V3.3M4.8 6.5 8 3.3l3.2 3.2" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
      </span>
    </div>
    <div id="branch-tree" class="scroll"></div>
  </aside>
  <div class="splitter" data-gutter="left" title="拖动调整宽度"></div>

  <section class="pane log">
    <div class="pane-head log-head">
      <span class="log-ref-pill">
        <svg class="pane-ico" viewBox="0 0 16 16" aria-hidden="true"><circle cx="4.5" cy="3.5" r="1.6" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="11.5" cy="5.5" r="1.6" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="4.5" cy="12.5" r="1.6" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M4.5 5.2v5.6M11.5 7.2c0 2.1-1.6 3-4.6 3H4.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>
        <span id="log-title" class="log-title">HEAD</span>
      </span>
      <span class="log-search">
        <select id="filter-scope" class="search-scope" title="检索范围" aria-label="检索范围">
          <option value="message">提交信息</option>
          <option value="author">提交人</option>
        </select>
        <span class="search-box">
          <svg class="search-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M7 1.5a5.5 5.5 0 1 0 3.4 9.9l3.1 3.1.9-.9-3.1-3.1A5.5 5.5 0 0 0 7 1.5zm0 1.2a4.3 4.3 0 1 1 0 8.6 4.3 4.3 0 0 1 0-8.6z"/></svg>
          <input id="filter-input" class="search-input" type="text" placeholder="搜索提交信息" aria-label="检索提交" spellcheck="false" autocomplete="off" />
          <button id="filter-clear" class="search-clear" type="button" title="清除检索" aria-label="清除检索">×</button>
        </span>
      </span>
      <span class="head-right">
        <span id="status" class="hint"></span>
        <button id="refresh" class="icon-btn" title="刷新" aria-label="刷新">
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.35-3.42M13 2.5v2.9h-2.9" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
      </span>
    </div>
    <div id="log-viewport" class="scroll">
      <div id="log-spacer"></div>
      <div id="log-rows"></div>
      <div id="log-empty" class="empty" hidden>没有匹配的提交</div>
    </div>
  </section>
  <div class="splitter" data-gutter="right" title="拖动调整宽度"></div>

  <aside class="pane details" id="details">
    <div class="pane-head details-head">
      <svg class="pane-ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 2.8A1.3 1.3 0 0 1 4.3 1.5h4.5L13 5.7v7.5a1.3 1.3 0 0 1-1.3 1.3H4.3A1.3 1.3 0 0 1 3 13.2V2.8Zm5.4-.1v3.4h3.4" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/></svg>
      <span id="commit-summary" class="log-title">未选择提交</span>
    </div>
    <div id="file-tree" class="scroll"></div>
  </aside>
</div>
<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}
