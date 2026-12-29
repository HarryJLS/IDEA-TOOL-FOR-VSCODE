import * as vscode from 'vscode';
import { getNonce } from './html';

export function buildIdeaDiffHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const resource = (...segments: string[]) => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, ...segments));
  const nonce = getNonce();
  // Monaco 动态创建样式，Worker 用本地脚本的 Blob 启动；无 CDN、网络请求或 eval。
  const csp = `default-src 'none'; script-src 'nonce-${nonce}' ${webview.cspSource}; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; img-src ${webview.cspSource} data:; worker-src blob:; connect-src ${webview.cspSource};`;
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${resource('dist', 'webview', 'diff', 'diffMain.css')}">
<link rel="stylesheet" href="${resource('media', 'diff.css')}">
<title>IDEA Diff</title></head><body>
<div id="diff-app" aria-label="代码差异对比">
  <header class="diff-toolbar" role="toolbar" aria-label="差异操作">
    <div class="toolbar-group">
      <button id="previous" class="icon-button" title="上一个更改 (Shift+F7)" aria-label="上一个更改"><span class="codicon codicon-arrow-up"></span></button>
      <button id="next" class="icon-button" title="下一个更改 (F7)" aria-label="下一个更改"><span class="codicon codicon-arrow-down"></span></button>
    </div>
    <span class="separator"></span>
    <div class="toolbar-group">
      <button id="sync" class="icon-button" title="同步滚动" aria-label="同步滚动" aria-pressed="true"><span class="codicon codicon-link"></span></button>
      <button id="whitespace" class="text-button" title="忽略空格与制表符" aria-pressed="false">忽略空白</button>
    </div>
    <span id="file-name" class="file-name"><span id="file-dir" class="file-dir"></span><span id="file-base" class="file-base"></span></span>
    <span id="diff-stats" class="diff-stats" aria-hidden="true"></span>
    <span id="counter" class="counter" role="status" aria-live="polite"></span>
    <span class="separator toolbar-end-sep"></span>
    <div class="toolbar-group">
      <button id="save" class="text-button save-button" title="保存工作区文件 (Ctrl+S)" hidden>保存</button>
      <button id="source" class="icon-button" title="跳转到源文件 (F4)" aria-label="跳转到源文件"><span class="codicon codicon-go-to-file"></span></button>
      <button id="native" class="text-button" title="使用 VS Code 原生对比，可编辑工作区文件">原生对比</button>
    </div>
  </header>
  <div class="diff-headings">
    <div id="left-title" class="revision"></div>
    <div class="bridge-heading" aria-hidden="true"></div>
    <div id="right-title" class="revision"></div>
  </div>
  <main id="diff-body">
    <div id="left-ruler" class="left-ruler" aria-hidden="true"><canvas id="left-ruler-canvas"></canvas><div id="left-ruler-thumb"></div></div>
    <section id="original" aria-label="原始版本"></section>
    <div id="left-gutter" class="center-gutter left-gutter" aria-hidden="true"><div class="gutter-hunks"></div><div class="gutter-lines"></div><div class="gutter-selects gutter-block-selects"></div></div>
    <div id="bridge" aria-hidden="true"><svg id="connections" xmlns="http://www.w3.org/2000/svg"></svg><div id="bridge-actions" class="bridge-actions"></div></div>
    <div id="right-gutter" class="center-gutter right-gutter" aria-hidden="true"><div class="gutter-hunks"></div><div class="gutter-lines"></div><div class="gutter-selects gutter-line-selects"></div></div>
    <section id="modified" aria-label="修改后版本"></section>
  </main>
  <div id="notice" class="notice" role="status" hidden></div>
  <div id="loading" class="loading" role="status">正在加载差异…</div>
</div>
<script nonce="${nonce}" id="diff-script" type="module" src="${resource('dist', 'webview', 'diff', 'diffMain.js')}" data-diff-worker="${resource('dist', 'webview', 'diff', 'diffWorker.js')}" data-editor-worker="${resource('dist', 'webview', 'diff', 'editorWorker.js')}"></script>
</body></html>`;
}
