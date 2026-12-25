import * as vscode from "vscode";
import { DebugSessionStateTracker } from "./debugState";
interface NodeData {
  kind: "thread" | "frame" | "scope" | "variable" | "watch" | "info";
  label: string;
  threadId?: number;
  frameId?: number;
  reference?: number;
  source?: string;
  line?: number;
  expression?: string;
}
export class DebugTree
  implements vscode.TreeDataProvider<NodeData>, vscode.Disposable
{
  private emitter = new vscode.EventEmitter<NodeData | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private tracker = new DebugSessionStateTracker();
  private stepRefreshTimer?: ReturnType<typeof setTimeout>;
  private generation = 0;
  private watches: string[] = [];
  private disposables: vscode.Disposable[] = [];
  constructor(context: vscode.ExtensionContext) {
    this.watches = context.workspaceState.get("starttool.watches", []);
    this.disposables.push(
      vscode.debug.registerDebugAdapterTrackerFactory("*", {
        createDebugAdapterTracker: (session) => ({
          onWillReceiveMessage: (message) => {
            this.tracker.onWillReceiveMessage(session.id, message);
          },
          onDidSendMessage: (message) => {
            const transition = this.tracker.onDidSendMessage(
              session.id,
              message,
            );
            if (
              !transition.changed ||
              session.id !== vscode.debug.activeDebugSession?.id
            ) {
              return;
            }
            if (transition.refresh === "debounced") {
              this.clearStepTimer();
              const sessionId = session.id;
              this.stepRefreshTimer = setTimeout(() => {
                this.stepRefreshTimer = undefined;
                this.tracker.clearStepping(sessionId);
                this.refresh();
              }, 120);
              return;
            }
            this.clearStepTimer();
            this.refresh();
          },
          onWillStopSession: () => {
            const transition = this.tracker.onSessionEnded(session.id);
            if (transition.changed) {
              this.clearStepTimer();
              this.refresh();
            }
          },
          onExit: () => {
            const transition = this.tracker.onSessionEnded(session.id);
            if (transition.changed) {
              this.clearStepTimer();
              this.refresh();
            }
          },
        }),
      }),
      vscode.debug.onDidStartDebugSession((session) => {
        this.tracker.onSessionStarted(session.id);
        this.clearStepTimer();
        this.refresh();
      }),
      vscode.debug.onDidChangeActiveDebugSession(() => {
        this.clearStepTimer();
        this.refresh();
      }),
      vscode.debug.onDidTerminateDebugSession((session) => {
        this.tracker.onSessionEnded(session.id);
        this.clearStepTimer();
        this.refresh();
      }),
      vscode.debug.onDidChangeActiveStackItem((item) => {
        if (item instanceof vscode.DebugStackFrame) {
          const transition = this.tracker.setActiveStackFrame(
            item.session.id,
            item.threadId,
            item.frameId,
          );
          if (transition.changed) {
            this.clearStepTimer();
            this.refresh();
          }
          return;
        }
        if (item === undefined) {
          const transition = this.tracker.onActiveStackItemCleared(
            vscode.debug.activeDebugSession?.id,
          );
          if (transition.changed) {
            this.clearStepTimer();
            this.refresh();
          }
        }
      }),
      vscode.commands.registerCommand(
        "starttool.debugFrame",
        async (node: NodeData) => {
          const session = vscode.debug.activeDebugSession;
          if (session) {
            if (node.threadId !== undefined) {
              this.tracker.selectThread(session.id, node.threadId);
            }
            if (node.frameId !== undefined) {
              this.tracker.selectFrame(session.id, node.frameId);
            }
          }
          this.refresh();
          if (node.source) {
            try {
              const doc = await vscode.workspace.openTextDocument(
                vscode.Uri.file(node.source),
              );
              const targetLine = Math.max(0, (node.line || 1) - 1);
              await vscode.window.showTextDocument(doc, {
                selection: new vscode.Range(targetLine, 0, targetLine, 0),
                preserveFocus: true,
              });
            } catch {
              /* Source file may be virtual or unavailable on disk. */
            }
          }
        },
      ),
      vscode.commands.registerCommand("starttool.watch", async () => {
        const expression = await vscode.window.showInputBox({
          prompt: "监视表达式（暂停时求值）",
        });
        if (expression?.trim()) {
          const expr = expression.trim();
          this.watches = context.workspaceState.get("starttool.watches", this.watches);
          if (!this.watches.includes(expr)) {
            this.watches = [...this.watches, expr];
            await context.workspaceState.update(
              "starttool.watches",
              this.watches,
            );
          }
          this.refresh();
        }
      }),
    );
  }
  private clearStepTimer(): void {
    if (this.stepRefreshTimer) {
      clearTimeout(this.stepRefreshTimer);
      this.stepRefreshTimer = undefined;
    }
  }
  refresh(): void {
    this.generation++;
    this.emitter.fire(undefined);
  }
  getTreeItem(n: NodeData): vscode.TreeItem {
    const item = new vscode.TreeItem(
      n.label,
      ["thread", "frame", "scope"].includes(n.kind) || (n.reference || 0) > 0
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None,
    );
    item.iconPath = new vscode.ThemeIcon(
      {
        thread: "debug-stackframe",
        frame: "symbol-method",
        scope: "symbol-namespace",
        variable: "symbol-variable",
        watch: "eye",
        info: "info",
      }[n.kind],
    );
    if (n.kind === "frame")
      item.command = {
        command: "starttool.debugFrame",
        title: "查看栈帧",
        arguments: [n],
      };
    return item;
  }
  async getChildren(n?: NodeData): Promise<NodeData[]> {
    const session = vscode.debug.activeDebugSession;
    const state = this.tracker.getState(session?.id);
    if (!session || state?.ended)
      return [
        { kind: "info", label: "启动调试后，在断点处查看线程、调用栈和变量" },
      ];
    if (!state?.paused)
      return [{ kind: "info", label: "程序正在运行；命中断点或暂停后刷新" }];
    const generation = this.generation;
    try {
      let result: NodeData[];
      if (!n) {
        const response = await session.customRequest("threads");
        result = (response.threads || []).map((t: any) => ({
          kind: "thread",
          label: t.name,
          threadId: t.id,
        }));
        result.push(
          ...this.watches.map((expression) => ({
            kind: "watch" as const,
            label: expression,
            expression,
            reference: 1,
          })),
        );
      } else if (n.kind === "thread") {
        const response = await session.customRequest("stackTrace", {
          threadId: n.threadId,
          startFrame: 0,
          levels: 100,
        });
        if (!state.frameId && response.stackFrames?.length) {
          this.tracker.syncResolvedSelection(
            session.id,
            n.threadId,
            response.stackFrames[0].id,
          );
        }
        result = (response.stackFrames || []).map((f: any) => ({
          kind: "frame",
          label: `${f.name}${f.source?.name ? `, ${f.source.name}:${f.line}` : ""}`,
          frameId: f.id,
          threadId: n.threadId,
          source: f.source?.path,
          line: f.line,
        }));
      } else if (n.kind === "frame") {
        const response = await session.customRequest("scopes", {
          frameId: n.frameId,
        });
        result = (response.scopes || []).map((s: any) => ({
          kind: "scope",
          label: s.name,
          reference: s.variablesReference,
        }));
      } else if (n.kind === "watch") {
        let frameId = state.frameId;
        if (frameId === undefined && state.threadId !== undefined) {
          const stack = await session.customRequest("stackTrace", {
            threadId: state.threadId,
            startFrame: 0,
            levels: 1,
          });
          frameId = stack.stackFrames?.[0]?.id;
        }
        const response = await session.customRequest("evaluate", {
          expression: n.expression,
          frameId,
          context: "watch",
        });
        result = [
          {
            kind: "variable",
            label: `${n.expression} = ${response.result}`,
            reference: response.variablesReference,
          },
        ];
      } else {
        const response = await session.customRequest("variables", {
          variablesReference: n.reference,
        });
        result = (response.variables || []).map((v: any) => ({
          kind: "variable",
          label: `${v.name} = ${v.value}`,
          reference: v.variablesReference,
        }));
      }
      return generation === this.generation ? result : [];
    } catch (error: any) {
      return [{ kind: "info", label: `无法读取: ${error.message}` }];
    }
  }
  dispose(): void {
    this.clearStepTimer();
    this.disposables.forEach((d) => d.dispose());
    this.emitter.dispose();
  }
}
