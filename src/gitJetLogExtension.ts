import * as path from 'path';
import * as vscode from 'vscode';
import { GitCliService } from './git/gitService';
import { DiffNavigator } from './provider/diffNavigator';
import { GitContentProvider } from './provider/gitContentProvider';
import { GitLogPanel } from './panel/gitLogPanel';
import { GitLogPanelViewProvider } from './panel/gitLogPanelView';
import { GitLogHomeProvider } from './views/gitLogHomeView';
import { GitCommitViewProvider } from './views/gitCommitView';
import { GitBlameProvider } from './provider/gitBlameProvider';
import { IdeaDiffPanel } from './panel/ideaDiffPanel';

/**
 * 扩展入口。
 *
 * 注册命令、diff 内容与 blame 注释提供者，接管 Git Log 页面的创建与销毁。
 * Git Log 默认展示在底部面板标签页（gitJetLog.openInPanel），也可改回编辑器标签页。
 * Git 读取只在 Git Log 页面被打开时发生（命令、活动栏图标、Blame 跳转，或重新点开它的标签页），
 * 激活阶段不做仓库 IO，因此即使装了插件也不会有后台开销。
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
  let refreshCommitView: ((repoRoot: string) => void) | undefined;
  let commitView: GitCommitViewProvider | undefined;
  const ideaDiff = new IdeaDiffPanel(
    context.extensionUri,
    diffNavigator,
    output,
    contentProvider,
    (repoRoot) => {
      refreshCommitView?.(repoRoot);
      GitLogPanel.refreshIfOpen(repoRoot);
    },
    (update) => commitView?.applyDiffSelection(update),
  );
  GitLogPanel.bindIdeaDiff(ideaDiff);
  context.subscriptions.push(ideaDiff);

  // 活动栏入口：图标不能直接绑命令，用一个空 TreeView 承接点击，
  // 视图变为可见时自动打开 Git Log 页面，达到「点图标即出页面」的效果
  registerEntryView(context, output);

  // 底部面板「Git Log」标签页：默认展示位置，与「终端」「IDEA 调试」并列
  const logPanelView = new GitLogPanelViewProvider(
    context.extensionUri,
    output,
    context.workspaceState,
    async () => {
      // 标签页被直接点开或随窗口恢复显示时，沿用上次查看的仓库，不打扰用户做选择
      const remembered = context.workspaceState.get<string>(GitLogPanelViewProvider.lastRepoKey);
      if (remembered && (await directoryExists(remembered))) {
        const git = new GitCliService(remembered);
        contentProvider.bind(git);
        return { kind: 'repo', git, repoRoot: remembered };
      }

      const roots = await listRepositories();
      if (roots.length === 0) return { kind: 'none' };
      // 多个仓库又没有可沿用的选择时，交给用户通过命令或活动栏图标来选，这里不弹选择框
      if (roots.length > 1) return { kind: 'ambiguous' };

      // 数据源与内容提供者保持同一仓库，否则 diff 会读错快照
      const git = new GitCliService(roots[0]);
      contentProvider.bind(git);
      return { kind: 'repo', git, repoRoot: roots[0] };
    },
  );
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(GitLogPanelViewProvider.viewId, logPanelView, {
      webviewOptions: { retainContextWhenHidden: false },
    }),
    logPanelView,
  );

  /**
   * 打开 Git Log：按配置选择展示位置，两种位置共用同一套页面逻辑，同一时刻只存在其中一个。
   * @param preserveFocus 打开后是否把焦点留在代码编辑器（例如从 Blame 跳转时）
   */
  const openGitLog = async (
    git: GitCliService,
    repoRoot: string,
    commitHash?: string,
    commitFile?: string,
    preserveFocus = false,
  ): Promise<void> => {
    const inPanel = vscode.workspace.getConfiguration('gitJetLog').get<boolean>('openInPanel', true);
    if (inPanel) {
      await logPanelView.show(git, repoRoot, commitHash, commitFile);
      return;
    }
    await GitLogPanel.show(git, repoRoot, context.extensionUri, output, commitHash, preserveFocus, commitFile);
  };

  // 左侧活动栏「Git Commit」视图：复刻 IntelliJ IDEA Commit 工具窗口，点图标直接展示
  commitView = new GitCommitViewProvider(
    context.extensionUri,
    contentProvider,
    output,
    (repoRoot) => GitLogPanel.refreshIfOpen(repoRoot),
    undefined,
    diffNavigator,
    ideaDiff,
    context.workspaceState,
  );
  GitLogPanel.bindCommitViewRefresh((repoRoot) => commitView.refreshIfVisible(repoRoot));
  refreshCommitView = (repoRoot) => commitView.refreshIfVisible(repoRoot);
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
    await openGitLog(git, repoRoot, hash, file, true);
    // 打开页面可能改变编辑器布局（下方分屏）或把焦点移到面板，完成后把焦点交还给原来的代码。
    if (editor && vscode.window.visibleTextEditors.includes(editor)
      && (!vscode.window.activeTextEditor || vscode.window.activeTextEditor === editor)) {
      await vscode.window.showTextDocument(editor.document, {
        viewColumn: editor.viewColumn, selection: editor.selection, preserveFocus: false,
      });
    }
  }, output));

  // diff 标题栏与快捷键上的上一个/下一个更改（到文件首尾自动跨文件并同步高亮）以及 F4 跳转源文件
  context.subscriptions.push(
    vscode.commands.registerCommand('gitJetLog.diffPrevFile', () => diffNavigator.navigate(-1)),
    vscode.commands.registerCommand('gitJetLog.diffNextFile', () => diffNavigator.navigate(1)),
    vscode.commands.registerCommand('gitJetLog.diffJumpToSource', () => diffNavigator.jumpToSource()),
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
      await openGitLog(git, repoRoot);
    }),
  );

  // 扩展卸载时关闭页面，释放 Webview 与 watcher
  context.subscriptions.push({ dispose: () => GitLogPanel.disposeAll() });
}

export function deactivateGitJetLog(): void {
  GitLogPanel.disposeAll();
}

/**
 * 注册活动栏入口视图。
 *
 * createTreeView 能拿到视图的可见性事件：用户点活动栏图标时，视图由不可见转为可见，
 * 这里顺势打开（或切换到）Git Log 页面，达到「点一下图标就出页面」的效果。
 * 侧边栏保持显示、不去收起：活动栏图标只能作为视图容器的入口，点击时侧边栏一定会先展开，
 * 再由扩展去收起只会让侧边栏闪一下。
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
    // 这里补一次判断，保证第一次点图标也能打开页面
    if (treeView.visible) {
      setTimeout(() => void vscode.commands.executeCommand('gitJetLog.open'), 0);
    }

    output.appendLine(`已注册活动栏入口视图 ${GitLogHomeProvider.viewId}`);
  } catch (e) {
    output.appendLine(`注册活动栏入口视图失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

/** 目录是否仍然存在；用于确认上次查看的仓库还可以直接恢复 */
async function directoryExists(dir: string): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(vscode.Uri.file(dir));
    return true;
  } catch {
    return false;
  }
}

/** 找出当前工作区里的全部 Git 仓库根目录；多个文件夹同属一个仓库时只算一个 */
async function listRepositories(): Promise<string[]> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const resolved = await Promise.all(folders.map((folder) => resolveGitRoot(folder.uri.fsPath)));
  const roots: string[] = [];
  for (const root of resolved) {
    if (root && !roots.includes(root)) roots.push(root);
  }
  return roots;
}

/** 找出当前工作区里可用的 Git 仓库；多根工作区时让用户选择 */
async function pickRepository(): Promise<string | undefined> {
  const roots = await listRepositories();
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
