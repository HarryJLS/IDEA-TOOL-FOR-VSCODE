import * as path from 'path';
import * as vscode from 'vscode';
import { GitCliService } from './git/gitService';
import { DiffNavigator } from './provider/diffNavigator';
import { GitContentProvider } from './provider/gitContentProvider';
import { GitLogPanel } from './panel/gitLogPanel';
import { GitLogHomeProvider } from './views/gitLogHomeView';
import { GitCommitViewProvider } from './views/gitCommitView';
import { GitBlameProvider } from './provider/gitBlameProvider';

/**
 * 扩展入口。
 *
 * 注册命令、diff 内容与 blame 注释提供者，接管面板的创建与销毁。
 * Git 读取由面板请求或用户主动开启 blame 触发，激活阶段不做仓库 IO，
 * 因此即使装了插件也不会有后台开销。
 */
export function activateGitJetLog(context: vscode.ExtensionContext): void {
  // 统一输出通道：既承载 git 命令输出，也用来记录激活日志，便于确认运行中的版本
  const output = vscode.window.createOutputChannel('IDEA Git');
  context.subscriptions.push(output);
  output.appendLine(`IDEA Git (IDEA-tool-for-vscode) v${context.extension.packageJSON.version} 已激活`);

  // 全局唯一的 diff 内容提供者；多仓库时通过 bind 切换数据源
  const contentProvider = new GitContentProvider();
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(GitContentProvider.scheme, contentProvider),
    contentProvider,
  );

  // 跨文件 Diff 变更导航器：统一托管 Git Log 与 Git Commit 打开的 Diff
  const diffNavigator = new DiffNavigator();
  context.subscriptions.push(diffNavigator);
  GitLogPanel.bindNavigator(diffNavigator);
  GitLogPanel.bindContentProvider(contentProvider);

  // 活动栏入口：图标不能直接绑命令，用一个空 TreeView 承接点击，
  // 视图变为可见时自动拉起编辑器面板，达到「点图标即出面板」的效果
  registerEntryView(context, output);

  // 左侧活动栏「Git Commit」视图：复刻 IntelliJ IDEA Commit 工具窗口，点图标直接展示
  const commitView = new GitCommitViewProvider(
    context.extensionUri,
    contentProvider,
    output,
    (repoRoot) => GitLogPanel.refreshIfOpen(repoRoot),
    undefined,
    diffNavigator,
  );
  GitLogPanel.bindCommitViewRefresh((repoRoot) => commitView.refreshIfVisible(repoRoot));
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(GitCommitViewProvider.viewId, commitView, {
      webviewOptions: { retainContextWhenHidden: false },
    }),
    commitView,
    vscode.commands.registerCommand('gitJetLog.openCommit', async () => {
      await vscode.commands.executeCommand(`${GitCommitViewProvider.viewId}.focus`);
    }),
  );

  context.subscriptions.push(new GitBlameProvider(async (repoRoot, hash, file) => {
    const editor = vscode.window.activeTextEditor;
    const git = new GitCliService(repoRoot);
    contentProvider.bind(git);
    await GitLogPanel.show(git, repoRoot, context.extensionUri, output, hash, true, file);
    // 首次创建下方分屏需要移动面板，完成后把焦点交还给上方代码。
    if (editor && vscode.window.visibleTextEditors.includes(editor)
      && (!vscode.window.activeTextEditor || vscode.window.activeTextEditor === editor)) {
      await vscode.window.showTextDocument(editor.document, {
        viewColumn: editor.viewColumn, selection: editor.selection, preserveFocus: false,
      });
    }
  }, output));

  // diff 标题栏与快捷键上的上一个/下一个更改（到文件首尾自动跨文件并同步高亮）
  context.subscriptions.push(
    vscode.commands.registerCommand('gitJetLog.diffPrevFile', () => diffNavigator.navigate(-1)),
    vscode.commands.registerCommand('gitJetLog.diffNextFile', () => diffNavigator.navigate(1)),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('gitJetLog.open', async () => {
      const repoRoot = await pickRepository();
      if (!repoRoot) {
        void vscode.window.showWarningMessage('IDEA Git：当前工作区未发现 Git 仓库。');
        return;
      }

      // 数据源与内容提供者保持同一仓库，否则 diff 会读错快照
      const git = new GitCliService(repoRoot);
      contentProvider.bind(git);
      await GitLogPanel.show(git, repoRoot, context.extensionUri, output);
    }),
  );

  // 扩展卸载时关闭面板，释放 Webview 与 watcher
  context.subscriptions.push({ dispose: () => GitLogPanel.disposeAll() });
}

export function deactivateGitJetLog(): void {
  GitLogPanel.disposeAll();
}

/**
 * 注册活动栏入口视图。
 *
 * createTreeView 能拿到视图的可见性事件：用户点活动栏图标时，视图由不可见转为可见，
 * 这里顺势打开（或聚焦）编辑器区的 Git Log 面板，达到「点一下图标就出面板」的效果。
 * 用 try/catch 兜底：个别窗口类型（如空窗口、远程窗口初始化早期）可能不允许创建树视图。
 */
function registerEntryView(context: vscode.ExtensionContext, output: vscode.OutputChannel): void {
  try {
    const treeView = vscode.window.createTreeView(GitLogHomeProvider.viewId, {
      treeDataProvider: new GitLogHomeProvider(),
    });

    context.subscriptions.push(
      treeView,
      treeView.onDidChangeVisibility((e) => {
        if (e.visible) void vscode.commands.executeCommand('gitJetLog.open');
      }),
    );

    // 首次点击图标会同时触发激活，「视图已经可见」时不会再收到可见性变化事件，
    // 这里补一次判断，保证第一次点图标也能打开面板
    if (treeView.visible) {
      setTimeout(() => void vscode.commands.executeCommand('gitJetLog.open'), 0);
    }

    output.appendLine(`已注册活动栏入口视图 ${GitLogHomeProvider.viewId}`);
  } catch (e) {
    output.appendLine(`注册活动栏入口视图失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

/** 找出当前工作区里可用的 Git 仓库；多根工作区时让用户选择 */
async function pickRepository(): Promise<string | undefined> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) return undefined;

  const roots: string[] = [];
  for (const folder of folders) {
    const root = await resolveGitRoot(folder.uri.fsPath);
    if (root && !roots.includes(root)) roots.push(root);
  }

  if (roots.length === 0) return undefined;
  if (roots.length === 1) return roots[0];

  const picked = await vscode.window.showQuickPick(
    roots.map((root) => ({ label: path.basename(root), description: root, root })),
    { placeHolder: '选择要查看的 Git 仓库' },
  );
  return picked?.root;
}

/** 用 rev-parse 确认目录确实在 Git 仓库内，并拿到仓库根目录 */
async function resolveGitRoot(cwd: string): Promise<string | undefined> {
  try {
    const out = await new GitCliService(cwd).run(['rev-parse', '--show-toplevel']);
    return out.trim() || undefined;
  } catch {
    return undefined;
  }
}
