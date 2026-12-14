import * as vscode from 'vscode';
import { getNonce } from '../panel/html';

/**
 * 生成左侧 Commit 工具窗口 Webview 的 HTML 骨架。
 * 布局 1:1 复刻 IntelliJ IDEA Commit 工具窗口：
 * 顶部工具栏 → 可勾选的文件变更区（Changes / Unversioned Files）→ 可拖动水平分隔条 → Amend / 历史栏 → 提交消息输入框 → 底部 Commit / Commit and Push / 选项齿轮。
 */
export function buildCommitHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const nonce = getNonce();
  const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'commit.css'));
  const scriptUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, 'dist', 'webview', 'commitMain.js'),
  );

  const csp = [
    "default-src 'none'",
    `style-src ${webview.cspSource}`,
    `script-src 'nonce-${nonce}'`,
    `img-src ${webview.cspSource} data:`,
  ].join('; ');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<link rel="stylesheet" href="${styleUri}" />
<title>Commit</title>
</head>
<body>
<div id="commit-app">
  <header class="toolbar-bar">
    <div class="toolbar-actions">
      <button id="btn-refresh" class="tb-btn" title="刷新更改 (Refresh)" aria-label="刷新更改">
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
          <path d="M13.2 8a5.2 5.2 0 1 1-1.35-3.5"/>
          <path d="M13.4 2.6v2.7h-2.7"/>
        </svg>
      </button>
      <button id="btn-rollback" class="tb-btn" title="回滚选中文件 (Rollback)" aria-label="回滚选中文件">
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
          <path d="M5.2 4.5 2.5 7l2.7 2.5"/>
          <path d="M3 7h6.3a3.7 3.7 0 0 1 0 7.4H6.5"/>
        </svg>
      </button>
      <button id="btn-diff" class="tb-btn" title="查看差异 (Show Diff)" aria-label="查看差异">
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
          <rect x="2" y="2.5" width="12" height="11" rx="1.4"/>
          <line x1="8" y1="2.5" x2="8" y2="13.5"/>
          <path d="M4.2 6h1.6M4.2 8.5h1.6M10.2 6h1.6M10.2 8.5h1.6"/>
        </svg>
      </button>
      <button id="btn-stash" class="tb-btn" title="储藏选中更改 (Stash)" aria-label="储藏选中更改">
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
          <path d="M8 2.5v6.8"/>
          <path d="M5.4 6.9 8 9.5l2.6-2.6"/>
          <path d="M2.6 10.5v2.2a1 1 0 0 0 1 1h8.8a1 1 0 0 0 1-1v-2.2"/>
        </svg>
      </button>
      <button id="btn-view-opts" class="tb-btn tb-btn-caret" title="视图选项 (View Options)" aria-label="视图选项">
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
          <path d="M1.6 8s2.3-4.2 6.4-4.2S14.4 8 14.4 8s-2.3 4.2-6.4 4.2S1.6 8 1.6 8z"/>
          <circle cx="8" cy="8" r="1.7"/>
        </svg>
        <span class="caret">▾</span>
      </button>
      <button id="btn-expand" class="tb-btn" title="全部展开 (Expand All)" aria-label="全部展开">
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
          <path d="M5 6.2 8 3.4l3 2.8"/>
          <path d="M5 9.8 8 12.6l3-2.8"/>
        </svg>
      </button>
      <button id="btn-collapse" class="tb-btn" title="全部折叠 (Collapse All)" aria-label="全部折叠">
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
          <path d="M5 3.6 8 6.4l3-2.8"/>
          <path d="M5 12.4 8 9.6l3 2.8"/>
        </svg>
      </button>
    </div>
    <div class="toolbar-meta">
      <select id="repo-select" class="repo-select hidden" title="切换 Git 仓库"></select>
      <span id="branch-badge" class="branch-badge" title="当前分支"></span>
    </div>
  </header>

  <section id="changes-pane" class="changes-pane" role="tree" aria-label="本地更改"></section>

  <div id="h-splitter" class="h-splitter" title="拖动调整提交框高度"></div>

  <section id="commit-pane" class="commit-pane">
    <div class="amend-bar">
      <label class="amend-toggle" title="将当前勾选的更改追加到最近一次本地提交，或仅修改提交说明">
        <input type="checkbox" id="chk-amend" />
        <span>Amend</span>
      </label>
      <span id="amend-target" class="amend-target hidden"></span>
      <button id="btn-history" class="tb-btn" title="提交消息历史 (Commit Message History)" aria-label="提交消息历史">
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="8" cy="8" r="5.6"/>
          <path d="M8 4.8V8l2.2 1.5"/>
        </svg>
      </button>
      <span id="selected-count" class="selected-count"></span>
    </div>

    <div id="inline-banner" class="inline-banner hidden" role="status"></div>

    <div class="msg-wrap">
      <textarea
        id="commit-msg"
        class="commit-msg"
        placeholder="Commit Message"
        spellcheck="false"
      ></textarea>
    </div>

    <footer class="action-bar">
      <div class="action-buttons">
        <button id="btn-commit" class="btn-primary" title="提交选中文件 (⌘↩ / Ctrl+Enter)">Commit</button>
        <button id="btn-commit-push" class="btn-secondary" title="提交并推送到远程 (⌘⇧↩ / Ctrl+Shift+Enter)">Commit and Push...</button>
      </div>
      <button id="btn-options" class="tb-btn gear-btn" title="提交选项 (Commit Options)" aria-label="提交选项">
        <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="8" cy="8" r="2.2"/>
          <path d="M13.2 9.4a1.1 1.1 0 0 0 .22 1.2l.04.04a1.3 1.3 0 0 1-1.84 1.84l-.04-.04a1.1 1.1 0 0 0-1.2-.22 1.1 1.1 0 0 0-.66 1v.12a1.3 1.3 0 0 1-2.6 0v-.06a1.1 1.1 0 0 0-.72-1 1.1 1.1 0 0 0-1.2.22l-.04.04a1.3 1.3 0 1 1-1.84-1.84l.04-.04a1.1 1.1 0 0 0 .22-1.2 1.1 1.1 0 0 0-1-.66h-.12a1.3 1.3 0 0 1 0-2.6h.06a1.1 1.1 0 0 0 1-.72 1.1 1.1 0 0 0-.22-1.2l-.04-.04a1.3 1.3 0 1 1 1.84-1.84l.04.04a1.1 1.1 0 0 0 1.2.22h.05a1.1 1.1 0 0 0 .66-1v-.12a1.3 1.3 0 0 1 2.6 0v.06a1.1 1.1 0 0 0 .66 1 1.1 1.1 0 0 0 1.2-.22l.04-.04a1.3 1.3 0 1 1 1.84 1.84l-.04.04a1.1 1.1 0 0 0-.22 1.2v.05a1.1 1.1 0 0 0 1 .66h.12a1.3 1.3 0 0 1 0 2.6h-.06a1.1 1.1 0 0 0-1 .66z"/>
        </svg>
      </button>
    </footer>
  </section>
</div>

<!-- 视图选项弹层 -->
<div id="view-opts-popover" class="popover hidden" role="menu">
  <div class="pop-section">视图显示</div>
  <label class="pop-check">
    <input type="checkbox" id="opt-group-dir" />
    <span>按目录分组 (Group by Directory)</span>
  </label>
  <label class="pop-check">
    <input type="checkbox" id="opt-single-diff" />
    <span>单击预览差异 (Preview Diff)</span>
  </label>
  <div class="pop-sep"></div>
  <div class="pop-section">双击文件 (Show on Double-Click)</div>
  <label class="pop-check">
    <input type="radio" name="dblclick-action" value="diff" id="opt-dbl-diff" />
    <span>打开差异对比 (Diff)</span>
  </label>
  <label class="pop-check">
    <input type="radio" name="dblclick-action" value="source" id="opt-dbl-source" />
    <span>跳转到源文件 (Source)</span>
  </label>
  <div class="pop-sep"></div>
  <button id="opt-check-all" class="pop-action">全选所有更改</button>
  <button id="opt-uncheck-all" class="pop-action">取消全部勾选</button>
</div>

<!-- 提交消息历史弹层 -->
<div id="history-popover" class="popover history-popover hidden" role="listbox" aria-label="提交消息历史">
  <div class="pop-section">最近提交消息</div>
  <div id="history-list" class="history-list"></div>
</div>

<!-- 底部提交选项弹层（对应 IDEA 齿轮弹层） -->
<div id="options-popover" class="popover options-popover hidden" role="dialog" aria-label="提交选项">
  <div class="pop-section">Git</div>
  <div class="pop-field">
    <label for="opt-author">Author:</label>
    <input type="text" id="opt-author" class="pop-input" placeholder="Name &lt;email&gt;" />
  </div>
  <label class="pop-check">
    <input type="checkbox" id="opt-signoff" />
    <span>Sign-off commit (-s)</span>
  </label>
  <label class="pop-check">
    <input type="checkbox" id="opt-run-hooks" checked />
    <span>Run Git hooks</span>
  </label>
  <div class="pop-sep"></div>
  <div class="pop-section">After Commit</div>
  <label class="pop-check">
    <input type="checkbox" id="opt-clear-msg" checked />
    <span>Clear message after commit</span>
  </label>
</div>

<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}
