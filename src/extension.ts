import * as vscode from "vscode";
import { activateStarttool } from "./starttoolExtension";
import { activateGitJetLog, deactivateGitJetLog } from "./gitJetLogExtension";

/**
 * Unified extension entry.
 *
 * The two feature sets keep independent namespaces (`starttool.*` and
 * `gitJetLog.*`) and share no mutable global state:
 * - Starttool registers IDEA-style run/debug/build features and waits for
 *   workspace trust before scanning any project files.
 * - Git JetLog registers git commands, webviews and providers immediately;
 *   it performs no repository IO until the user opens a panel or blame.
 */
export async function activate(context: vscode.ExtensionContext): Promise<void> {
  activateGitJetLog(context);
  await activateStarttool(context);
}

export function deactivate(): void {
  deactivateGitJetLog();
}
