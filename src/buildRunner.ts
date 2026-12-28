import * as vscode from "vscode";
import path from "node:path";
import { ConfigStore } from "./store";
import { makeConfig, resolveProjectPath } from "./model";
import { resolveRuntimeToolchain } from "./ideaSdk";
import {
  buildCustomCommandPlan,
  buildKindToRunKind,
  BuildProject,
  BuildTask,
  buildTaskCommand,
  defaultCompileTask,
  defaultSyncTask,
  isWithinDir,
} from "./buildModel";

interface PendingBuild {
  cancelled: boolean;
}

export class BuildRunner implements vscode.Disposable {
  private running = new Set<vscode.TaskExecution>();
  private starting = new Set<PendingBuild>();
  private ended = new WeakSet<vscode.TaskExecution>();
  private syncProjects = new Map<vscode.TaskExecution, BuildProject>();
  private cleanupTimers = new Set<ReturnType<typeof setTimeout>>();
  private disposables: vscode.Disposable[] = [];
  private _skipTests = false;

  constructor(
    private context: vscode.ExtensionContext,
    private store: ConfigStore,
    private onStateChanged: () => void,
  ) {
    this._skipTests = context.workspaceState.get("starttool.buildSkipTests", false);
    this.updateContext();

    this.disposables.push(
      vscode.tasks.onDidEndTask((e) => {
        this.ended.add(e.execution);
        const removed = this.running.delete(e.execution);
        if (this.syncProjects.has(e.execution)) {
          // Allow onDidEndTaskProcess to consume syncProjects if it fires right after onDidEndTask.
          const timer = setTimeout(() => {
            this.cleanupTimers.delete(timer);
            this.syncProjects.delete(e.execution);
          }, 50);
          this.cleanupTimers.add(timer);
        }
        if (removed) {
          this.updateContext();
          this.onStateChanged();
        }
      }),
      vscode.tasks.onDidEndTaskProcess((e) => {
        const synced = this.syncProjects.get(e.execution);
        if (synced) {
          this.syncProjects.delete(e.execution);
          if (e.exitCode === 0 && (synced.kind === "maven" || synced.kind === "gradle")) {
            void this.refreshJavaLanguageServer(synced);
          }
        }
      }),
    );
  }

  get skipTests(): boolean {
    return this._skipTests;
  }

  get runningCount(): number {
    return this.running.size + this.starting.size;
  }

  async toggleSkipTests(): Promise<boolean> {
    this._skipTests = !this._skipTests;
    await this.context.workspaceState.update("starttool.buildSkipTests", this._skipTests);
    this.updateContext();
    this.onStateChanged();
    return this._skipTests;
  }

  private updateContext(): void {
    void vscode.commands.executeCommand("setContext", "starttool.buildRunning", this.runningCount > 0);
    void vscode.commands.executeCommand("setContext", "starttool.buildSkipTests", this._skipTests);
  }

  private async resolveProjectToolchain(project: BuildProject): Promise<string | undefined> {
    if (project.kind === "dotnet") return undefined;
    const runKind = buildKindToRunKind(project.kind);
    const current = this.store.current();
    const projectDir = path.resolve(project.dir);
    const matching = this.store.configs.filter(
      (c) => c.root === project.root && buildKindMatches(c.kind, runKind),
    );
    const score = (c: (typeof matching)[number]): number => {
      const cfgDir = resolveProjectPath(c.root, c.cwd || ".");
      if (cfgDir === projectDir) return 4;
      if (isWithinDir(cfgDir, projectDir)) return 3;
      if (isWithinDir(projectDir, cfgDir)) return 2;
      return 1;
    };
    const best = matching.sort((a, b) => {
      const diff = score(b) - score(a);
      if (diff !== 0) return diff;
      const aCur = current?.id === a.id ? 1 : 0;
      const bCur = current?.id === b.id ? 1 : 0;
      return bCur - aCur;
    })[0];
    const candidate =
      best || makeConfig(project.root, runKind, "", project.name, { cwd: project.dir });
    try {
      const resolved = await resolveRuntimeToolchain(candidate);
      return resolved.toolchainPath;
    } catch {
      return undefined;
    }
  }

  private async refreshJavaLanguageServer(project: BuildProject): Promise<void> {
    try {
      const commands = await vscode.commands.getCommands(true);
      if (commands.includes("java.projectConfiguration.update")) {
        await vscode.commands.executeCommand(
          "java.projectConfiguration.update",
          vscode.Uri.file(project.file),
        );
      }
    } catch { /* Java extension may not be installed or active */ }
  }

  async runTask(project: BuildProject, task: BuildTask): Promise<void> {
    if (!vscode.workspace.isTrusted) {
      throw new Error("请先信任工作区再执行编译或加载依赖");
    }
    const folder = vscode.workspace.workspaceFolders?.find((f) => f.uri.fsPath === project.root);
    if (!folder) throw new Error("找不到项目所属工作区");

    const attempt: PendingBuild = { cancelled: false };
    this.starting.add(attempt);
    this.updateContext();
    this.onStateChanged();
    try {
      const toolchainPath = await this.resolveProjectToolchain(project);
      if (attempt.cancelled) return;
      const python = vscode.workspace
        .getConfiguration("starttool", folder.uri)
        .get("python", "python3");
      const plan = buildTaskCommand(project, task, {
        skipTests: this._skipTests,
        toolchainPath,
        python,
      });
      await this.executePlan(folder, project, task.label, task.role === "sync", plan, attempt);
    } finally {
      this.starting.delete(attempt);
      this.updateContext();
      this.onStateChanged();
    }
  }

  async runCustom(project: BuildProject, rawCommand: string): Promise<void> {
    if (!vscode.workspace.isTrusted) {
      throw new Error("请先信任工作区再执行构建命令");
    }
    const folder = vscode.workspace.workspaceFolders?.find((f) => f.uri.fsPath === project.root);
    if (!folder) throw new Error("找不到项目所属工作区");

    const attempt: PendingBuild = { cancelled: false };
    this.starting.add(attempt);
    this.updateContext();
    this.onStateChanged();
    try {
      const toolchainPath = await this.resolveProjectToolchain(project);
      if (attempt.cancelled) return;
      const python = vscode.workspace
        .getConfiguration("starttool", folder.uri)
        .get("python", "python3");
      const plan = buildCustomCommandPlan(project, rawCommand, { toolchainPath, python });
      await this.executePlan(folder, project, rawCommand.trim(), false, plan, attempt);
    } finally {
      this.starting.delete(attempt);
      this.updateContext();
      this.onStateChanged();
    }
  }

  async compileProject(project: BuildProject): Promise<void> {
    const task = defaultCompileTask(project);
    if (!task) throw new Error(`项目 ${project.name} 没有可用的编译任务`);
    await this.runTask(project, task);
  }

  async syncProject(project: BuildProject): Promise<void> {
    const task = defaultSyncTask(project);
    if (!task) throw new Error(`项目 ${project.name} 没有可用的依赖加载任务`);
    await this.runTask(project, task);
  }

  private createExecution(plan: {
    executable: string;
    args: string[];
    cwd: string;
    env: Record<string, string>;
  }): vscode.ProcessExecution | vscode.ShellExecution {
    const options = { cwd: plan.cwd, env: plan.env };
    if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(plan.executable)) {
      return new vscode.ShellExecution(
        { value: plan.executable, quoting: vscode.ShellQuoting.Strong },
        plan.args.map((value) => ({ value, quoting: vscode.ShellQuoting.Strong })),
        options,
      );
    }
    return new vscode.ProcessExecution(plan.executable, plan.args, options);
  }

  private async executePlan(
    folder: vscode.WorkspaceFolder,
    project: BuildProject,
    label: string,
    isSync: boolean,
    plan: { executable: string; args: string[]; cwd: string; env: Record<string, string> },
    attempt: PendingBuild,
  ): Promise<void> {
    const kindLabel =
      project.kind === "maven"
        ? "Maven"
        : project.kind === "gradle"
          ? "Gradle"
          : project.kind === "go"
            ? "Go"
            : project.kind === "rust"
              ? "Cargo"
              : project.kind === "npm"
                ? (project.packageManager || "npm")
                : project.kind === "dotnet"
                  ? ".NET"
                  : "Python";
    const task = new vscode.Task(
      { type: "starttool-build", projectId: project.id, label },
      folder,
      `${kindLabel}: ${label} (${project.name})`,
      "IDEA Build",
      this.createExecution(plan),
      [],
    );
    task.group = vscode.TaskGroup.Build;
    task.presentationOptions = {
      reveal: vscode.TaskRevealKind.Always,
      focus: true,
      panel: vscode.TaskPanelKind.Dedicated,
      clear: true,
      showReuseMessage: true,
    };
    const execution = await vscode.tasks.executeTask(task);
    if (attempt.cancelled) {
      execution.terminate();
      return;
    }
    if (!this.ended.has(execution)) {
      this.running.add(execution);
      if (isSync) this.syncProjects.set(execution, project);
    }
  }

  stopAll(): void {
    for (const attempt of this.starting) {
      attempt.cancelled = true;
    }
    for (const exec of Array.from(this.running)) {
      exec.terminate();
    }
  }

  dispose(): void {
    for (const timer of this.cleanupTimers) clearTimeout(timer);
    this.cleanupTimers.clear();
    this.disposables.forEach((d) => d.dispose());
  }
}

function buildKindMatches(configKind: string, targetKind: string): boolean {
  if (configKind === targetKind) return true;
  if (targetKind === "npm" && (configKind === "node" || configKind === "typescript")) return true;
  return false;
}
