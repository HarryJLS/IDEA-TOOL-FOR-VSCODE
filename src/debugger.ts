import * as vscode from "vscode";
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
  private stopped = false;
  private generation = 0;
  private frameId?: number;
  private threadId?: number;
  private watches: string[] = [];
  private disposables: vscode.Disposable[] = [];
  constructor(context: vscode.ExtensionContext) {
    this.watches = context.workspaceState.get("starttool.watches", []);
    this.disposables.push(
      vscode.debug.registerDebugAdapterTrackerFactory("*", {
        createDebugAdapterTracker: (session) => ({
          onDidSendMessage: (message) => {
            if (session.id !== vscode.debug.activeDebugSession?.id) return;
            if (message.type === "event" && message.event === "stopped") {
              this.stopped = true;
              this.threadId = message.body?.threadId;
              this.frameId = undefined;
              this.refresh();
            }
            if (
              message.type === "event" &&
              ["continued", "terminated", "exited"].includes(message.event)
            ) {
              this.stopped = false;
              this.frameId = undefined;
              this.refresh();
            }
          },
        }),
      }),
      vscode.debug.onDidChangeActiveDebugSession(() => {
        this.stopped = false;
        this.frameId = undefined;
        this.refresh();
      }),
      vscode.debug.onDidChangeActiveStackItem((item) => {
        if (item instanceof vscode.DebugStackFrame) {
          this.frameId = item.frameId;
          this.threadId = item.threadId;
          this.stopped = true;
          this.refresh();
        }
      }),
      vscode.commands.registerCommand(
        "starttool.debugFrame",
        async (node: NodeData) => {
          this.frameId = node.frameId;
          this.threadId = node.threadId;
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
    if (!session)
      return [
        { kind: "info", label: "启动调试后，在断点处查看线程、调用栈和变量" },
      ];
    if (!this.stopped)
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
        if (!this.frameId && response.stackFrames?.length) {
          this.frameId = response.stackFrames[0].id;
          this.threadId = n.threadId;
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
        let frameId = this.frameId;
        if (frameId === undefined && this.threadId !== undefined) {
          const stack = await session.customRequest("stackTrace", {
            threadId: this.threadId,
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
    this.disposables.forEach((d) => d.dispose());
    this.emitter.dispose();
  }
}
