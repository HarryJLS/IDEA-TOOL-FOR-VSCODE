import * as vscode from "vscode";
import { activateStarttool } from "./starttoolExtension";
import { activateGitJetLog, deactivateGitJetLog } from "./gitJetLogExtension";
import { registerRouteSearch } from "./routeSearchCommand";
import { registerRouteCodeLens } from "./routeCodeLens";
import { registerCodeNav } from "./codeNavController";

/**
 * Unified extension entry.
 *
 * Feature sets keep independent namespaces (`starttool.*` and
 * `gitJetLog.*`) and share no mutable global state. Each subsystem is activated
 * in its own error boundary so a failure in one never disables the other:
 * - Git JetLog registers git commands, webviews and providers immediately;
 *   it performs no repository IO until the user opens a panel or blame.
 * - Starttool registers IDEA-style run/debug/build features and waits for
 *   workspace trust before scanning any project files.
 * - Route search registers its command immediately and indexes on demand.
 */
export async function activate(context: vscode.ExtensionContext): Promise<void> {
  try {
    registerRouteSearch(context);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    void vscode.window.showErrorMessage(`IDEA 路由检索激活失败: ${msg}`);
  }
  try {
    registerRouteCodeLens(context);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    void vscode.window.showErrorMessage(`IDEA 路由复制按钮激活失败: ${msg}`);
  }
  try {
    registerCodeNav(context);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    void vscode.window.showErrorMessage(`IDEA 代码关联导航激活失败: ${msg}`);
  }
  try {
    activateGitJetLog(context);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    void vscode.window.showErrorMessage(`IDEA Git 激活失败: ${msg}`);
  }

  try {
    await activateStarttool(context);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    void vscode.window.showErrorMessage(`IDEA Tool 启动模块激活失败: ${msg}`);
  }
}

export function deactivate(): void {
  deactivateGitJetLog();
}
