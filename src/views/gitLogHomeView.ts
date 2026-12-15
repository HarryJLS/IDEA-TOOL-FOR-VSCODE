import * as vscode from 'vscode';

/**
 * 活动栏入口的占位视图。
 *
 * 这里用 TreeView 而不是 WebviewView：TreeView 是所有 VS Code 版本都稳定支持的视图类型，
 * 不会再出现「没有可提供视图数据的已注册数据提供程序」。
 * 视图本身不展示任何条目，只负责在变为可见时把 Git Log 页面打开（默认在底部面板标签页）；
 * 空内容的提示文案由 package.json 的 contributes.viewsWelcome 提供。
 */
export class GitLogHomeProvider implements vscode.TreeDataProvider<vscode.TreeItem> {
  static readonly viewId = 'gitJetLog.home';

  getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
    return element;
  }

  /** 返回空数组，让 VS Code 显示 viewsWelcome 里的提示与兜底链接 */
  getChildren(): vscode.TreeItem[] {
    return [];
  }
}
