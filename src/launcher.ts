import * as vscode from "vscode";
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { parseEnvFile, resolveProjectPath, RunConfig } from "./model";
import { sessionConfigId, rootSession } from "./sessions";
import { debugPlan, debuggerExtensions, runPlan } from "./launchPlan";
import { resolveRuntimeToolchain } from "./ideaSdk";

async function resolveConfigEnv(c: RunConfig): Promise<Record<string, string>> {
  const merged: Record<string, string> = {};
  if (c.envFiles?.length) {
    for (const rawPath of c.envFiles) {
      const trimmed = rawPath.trim();
      if (!trimmed) continue;
      const resolved = resolveProjectPath(c.root, trimmed);
      try {
        const text = await fs.readFile(resolved, "utf8");
        Object.assign(merged, parseEnvFile(text));
      } catch {
        throw new Error(`无法读取环境变量文件: ${trimmed}`);
      }
    }
  }
  return { ...merged, ...c.env };
}

export class Launcher implements vscode.Disposable {
  private tasks = new Map<string, Set<vscode.TaskExecution>>();
  private endedTasks = new WeakSet<vscode.TaskExecution>();
  private starting = new Map<string, { configId: string; cancelled: boolean; attached: boolean }>();
  private sessions = new Map<string, Set<vscode.DebugSession>>();
  private lastMode = new Map<string, boolean>();
  private disposables: vscode.Disposable[] = [];

  constructor(private changed: () => void) {
    this.disposables.push(
      vscode.tasks.onDidEndTask((e) => {
        this.endedTasks.add(e.execution);
        let modified = false;
        for (const [id, set] of this.tasks) {
          if (set.delete(e.execution)) {
            modified = true;
            if (set.size === 0) this.tasks.delete(id);
          }
        }
        if (modified) changed();
      }),
      vscode.debug.onDidStartDebugSession((session) => {
        const id = sessionConfigId(session);
        if (!id) return;
        const root = rootSession(session);
        let set = this.sessions.get(id);
        if (!set) {
          set = new Set();
          this.sessions.set(id, set);
        }
        set.add(root);
        const attempt = this.starting.get(root.configuration.__starttoolLaunchId);
        if (attempt) {
          attempt.attached = true;
          if (attempt.cancelled) {
            void vscode.debug.stopDebugging(root).then(undefined, (error) => {
              vscode.window.showErrorMessage(`无法终止调试进程: ${error.message}`);
            });
          }
        }
        changed();
      }),
      vscode.debug.onDidTerminateDebugSession((session) => {
        let modified = false;
        for (const [id, set] of this.sessions) {
          for (const s of set) {
            if (s.id === session.id) {
              set.delete(s);
              modified = true;
            }
          }
          if (set.size === 0) this.sessions.delete(id);
        }
        if (modified) changed();
      }),
    );
  }

  async launch(c: RunConfig, debugging: boolean): Promise<void> {
    if (!vscode.workspace.isTrusted)
      throw new Error("请先信任工作区再启动项目");
    if (!c.allowParallel && this.running(c.id)) {
      vscode.window.showInformationMessage(
        `“${c.name}”正在运行，请先停止或点击重新运行。`,
      );
      return;
    }
    const launchId = randomUUID();
    const attempt = { configId: c.id, cancelled: false, attached: false };
    this.starting.set(launchId, attempt);
    this.lastMode.set(c.id, debugging);
    this.changed();
    try {
      const folder = vscode.workspace.workspaceFolders?.find(
        (f) => f.uri.fsPath === c.root,
      );
      if (!folder) throw new Error("找不到配置所属工作区");
      const mergedEnv = await resolveConfigEnv(c);
      c = await resolveRuntimeToolchain(c);
      if (attempt.cancelled) return;

      if (debugging || c.kind === "java") {
        const plan = debugPlan(c, mergedEnv);
        const type = String(plan.type);
        const available = vscode.extensions.all.some((ext) =>
          (ext.packageJSON.contributes?.debuggers || []).some(
            (d: any) => d.type === type,
          ),
        );
        if (!available) {
          const ext = debuggerExtensions[type];
          throw new Error(`请安装调试扩展 ${ext || type} 后再启动。`);
        }
        const ok = await vscode.debug.startDebugging(folder, {
          type: String(plan.type),
          name: c.name,
          request: String(plan.request || "launch"),
          ...plan,
          noDebug: !debugging,
          __starttoolLaunchId: launchId,
        });
        if (attempt.cancelled) {
          await this.stop(c);
          return;
        }
        if (!ok) throw new Error("调试器未能启动，请检查配置和调试控制台");
        if (debugging) {
          await vscode.commands
            .executeCommand("starttool.debugPanel.focus")
            .then(undefined, () =>
              vscode.commands.executeCommand("workbench.view.debug"),
            );
        }
      } else {
        const p = runPlan(
          c,
          vscode.workspace
            .getConfiguration("starttool", folder.uri)
            .get("python", "python3"),
          mergedEnv,
        );
        const task = new vscode.Task(
          { type: "starttool", id: c.id },
          folder,
          `运行 ${c.name}`,
          "IDEA Start Tool",
          new vscode.ShellExecution(p.executable, p.args, {
            cwd: p.cwd,
            env: p.env,
          }),
          [],
        );
        task.presentationOptions = {
          reveal: vscode.TaskRevealKind.Always,
          focus: true,
          panel: c.allowParallel
            ? vscode.TaskPanelKind.New
            : vscode.TaskPanelKind.Dedicated,
          clear: true,
          showReuseMessage: true,
        };
        const execution = await vscode.tasks.executeTask(task);
        attempt.attached = true;
        if (attempt.cancelled) {
          execution.terminate();
        } else if (!this.endedTasks.has(execution)) {
          let set = this.tasks.get(c.id);
          if (!set) {
            set = new Set();
            this.tasks.set(c.id, set);
          }
          set.add(execution);
        }
      }
    } finally {
      this.starting.delete(launchId);
      this.changed();
    }
  }

  async rerun(c: RunConfig, debugging?: boolean): Promise<void> {
    const mode = debugging ?? this.lastMode.get(c.id) ?? false;
    if (this.running(c.id)) {
      await this.stop(c);
      const deadline = Date.now() + 4000;
      while (this.running(c.id) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 80));
      }
    }
    await this.launch(c, mode);
  }

  async stop(c?: RunConfig): Promise<void> {
    for (const attempt of this.starting.values()) {
      if (!c || attempt.configId === c.id) attempt.cancelled = true;
    }
    if (!c) {
      // Stop all running if none specifically passed
      for (const set of this.tasks.values()) {
        for (const exec of set) exec.terminate();
      }
      for (const set of this.sessions.values()) {
        for (const s of set) await vscode.debug.stopDebugging(s);
      }
      return;
    }
    const taskSet = this.tasks.get(c.id);
    if (taskSet) {
      for (const exec of taskSet) exec.terminate();
    }
    const sessionSet = this.sessions.get(c.id);
    if (sessionSet) {
      for (const s of Array.from(sessionSet)) {
        await vscode.debug.stopDebugging(s);
      }
    }
  }

  running(id: string): boolean {
    return (
      (this.tasks.get(id)?.size || 0) > 0 ||
      Array.from(this.starting.values()).some((attempt) => attempt.configId === id) ||
      (this.sessions.get(id)?.size || 0) > 0
    );
  }

  isDebugging(id: string): boolean {
    return (this.sessions.get(id)?.size || 0) > 0 && (this.lastMode.get(id) ?? true);
  }

  runningIds(): string[] {
    const ids = new Set<string>();
    for (const [id, set] of this.tasks) if (set.size > 0) ids.add(id);
    for (const attempt of this.starting.values()) ids.add(attempt.configId);
    for (const [id, set] of this.sessions) if (set.size > 0) ids.add(id);
    return Array.from(ids);
  }

  runningCount(): number {
    let count = 0;
    for (const set of this.tasks.values()) count += set.size;
    for (const set of this.sessions.values()) count += set.size;
    for (const attempt of this.starting.values()) if (!attempt.attached) count++;
    return count;
  }

  dispose(): void {
    this.disposables.forEach((d) => d.dispose());
  }
}
