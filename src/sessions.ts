import * as vscode from "vscode";
export function sessionConfigId(
  session: vscode.DebugSession | undefined,
): string | undefined {
  while (session) {
    const id = session.configuration.__starttoolId;
    if (typeof id === "string") return id;
    session = session.parentSession;
  }
  return undefined;
}
export function rootSession(session: vscode.DebugSession): vscode.DebugSession {
  while (session.parentSession) session = session.parentSession;
  return session;
}
