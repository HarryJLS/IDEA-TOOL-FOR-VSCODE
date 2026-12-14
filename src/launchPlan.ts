import fs from "node:fs";
import path from "node:path";
import {
  PackageManager,
  resolveProjectPath,
  RunConfig,
  splitArgs,
} from "./model";
import { rustupToolchainName } from "./toolchains";
import { cargoRunCommand } from "./cargoCommand";

export interface ProcessPlan {
  executable: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

function isCargoShim(executablePath: string): boolean {
  const bin = path.dirname(executablePath);
  return path.basename(bin) === "bin" && path.basename(path.dirname(bin)) === ".cargo";
}

function resolveGoDebugProgram(c: RunConfig, cwd: string): string {
  if (c.goKind !== "PACKAGE") return path.resolve(cwd, c.entry || ".");
  const pkg = c.entry.trim();
  if (!pkg) return cwd;
  for (const dir of new Set([cwd, c.root])) {
    try {
      const goMod = fs.readFileSync(path.join(dir, "go.mod"), "utf8");
      const mod = /^\s*module\s+(\S+)/m.exec(goMod)?.[1]?.replace(/^["']|["']$/g, "");
      if (mod && (pkg === mod || pkg.startsWith(mod + "/"))) {
        const sub = pkg === mod ? "" : pkg.slice(mod.length + 1);
        const target = path.join(dir, sub);
        if (fs.existsSync(target)) return target;
      }
    } catch { /* no go.mod in dir */ }
  }
  return pkg;
}

export function toolchainEnv(c: RunConfig, base: Record<string, string>): Record<string, string> {
  if (!c.toolchainPath) return base;
  const bin = path.dirname(c.toolchainPath);
  const env = { ...base };
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === "PATH") || "PATH";
  const inheritedPath = Object.entries(process.env).find(([key]) => key.toUpperCase() === "PATH")?.[1] || "";
  env[pathKey] = [bin, env[pathKey] ?? inheritedPath].filter(Boolean).join(path.delimiter);
  if (c.kind === "java") env.JAVA_HOME = path.dirname(bin);
  if (c.kind === "go") {
    env.GOROOT = path.dirname(bin);
    env.GOTOOLCHAIN = "local";
  }
  if (c.kind === "rust") {
    const tcName = rustupToolchainName(c.toolchainPath);
    if (tcName) env.RUSTUP_TOOLCHAIN = tcName;
    if (tcName || !isCargoShim(c.toolchainPath)) {
      env.RUSTC = path.join(bin, process.platform === "win32" ? "rustc.exe" : "rustc");
    }
  }
  return env;
}

function pmExecutable(pm: PackageManager = "npm"): string {
  if (process.platform === "win32") {
    if (pm === "bun") return "bun.exe";
    return `${pm}.cmd`;
  }
  return pm;
}

function effectiveJavaVmArgs(c: RunConfig): string {
  const base = c.vmArgs.trim();
  if (
    c.activeProfiles?.trim() &&
    !/-Dspring\.profiles\.active=/.test(base)
  ) {
    const profileFlag = `-Dspring.profiles.active=${c.activeProfiles.trim()}`;
    return base ? `${base} ${profileFlag}` : profileFlag;
  }
  return base;
}

export function runPlan(
  c: RunConfig,
  python = "python3",
  mergedEnv?: Record<string, string>,
): ProcessPlan {
  const cwd = resolveProjectPath(c.root, c.cwd);
  const args = splitArgs(c.args);
  const file = resolveProjectPath(c.root, c.entry);
  const env = toolchainEnv(c, mergedEnv ?? c.env);
  const result = (executable: string, params: string[]): ProcessPlan => ({
    executable,
    args: params,
    cwd,
    env,
  });

  switch (c.kind) {
    case "rust": {
      const command = cargoRunCommand(c);
      // +toolchain is a rustup proxy argument, not a direct Cargo binary argument.
      const cargo = [
        ...(command.toolchain && !c.toolchainPath ? [`+${command.toolchain}`] : []),
        ...command.cargoArgs,
        ...(command.programArgs.length ? ["--", ...command.programArgs] : []),
      ];
      return result(c.toolchainPath || "cargo", cargo);
    }
    case "python":
      return result(c.toolchainPath || c.interpreter || python, [
        ...(c.pythonModule ? ["-m", c.pythonModule] : [file]),
        ...args,
      ]);
    case "node":
      return result(c.toolchainPath || c.interpreter || "node", [
        ...splitArgs(c.vmArgs),
        file,
        ...args,
      ]);
    case "typescript": {
      const vmArgs = splitArgs(c.vmArgs);
      if (c.interpreter && !c.toolchainPath) {
        return result(c.interpreter, [...vmArgs, file, ...args]);
      }
      if (c.packageManager === "bun" && !c.toolchainPath) {
        return result(pmExecutable("bun"), ["run", ...vmArgs, file, ...args]);
      }
      return result(process.platform === "win32" ? "npx.cmd" : "npx", [
        "tsx",
        ...vmArgs,
        file,
        ...args,
      ]);
    }
    case "npm": {
      const pm = c.packageManager || "npm";
      const pmArgs =
        pm === "yarn"
          ? [c.entry, ...args]
          : ["run", c.entry, ...(args.length ? ["--", ...args] : [])];
      return result(pmExecutable(pm), pmArgs);
    }
    case "go": {
      const goArgs = splitArgs(c.vmArgs);
      return result(c.toolchainPath || "go", ["run", ...goArgs, c.entry || ".", ...args]);
    }
    case "shell": {
      const command = c.command ? splitArgs(c.command) : [file];
      if (!command.length) throw new Error("请输入命令");
      return result(command[0], [...command.slice(1), ...args]);
    }
    case "java":
      throw new Error("Java 运行使用 Java 调试扩展");
    default:
      throw new Error(c.unsupportedReason || "当前配置尚不支持运行");
  }
}

export function debugPlan(
  c: RunConfig,
  mergedEnv?: Record<string, string>,
): Record<string, unknown> {
  const cwd = resolveProjectPath(c.root, c.cwd);
  const args = splitArgs(c.args);
  const file = resolveProjectPath(c.root, c.entry);
  const env = toolchainEnv(c, mergedEnv ?? c.env);
  const common = {
    name: c.name,
    request: "launch",
    cwd,
    env,
    __starttoolId: c.id,
  };

  let plan: Record<string, unknown>;
  switch (c.kind) {
    case "java":
      plan = {
        ...common,
        type: "java",
        ...(c.toolchainPath ? { javaExec: c.toolchainPath } : {}),
        mainClass: c.mainClass || c.entry,
        projectName: c.module || undefined,
        args: c.args,
        vmArgs: effectiveJavaVmArgs(c),
        console: "integratedTerminal",
      };
      break;
    case "rust": {
      const command = cargoRunCommand(c);
      const cargoArgs = [
        ...(command.toolchain && !c.toolchainPath ? [`+${command.toolchain}`] : []),
        "build",
        ...command.cargoArgs.slice(1),
      ];
      plan = {
        ...common,
        type: "lldb",
        cargo: {
          args: cargoArgs,
          ...(c.toolchainPath ? { env, cwd } : {}),
          filter: { ...(c.bin ? { name: c.bin } : {}), kind: "bin" },
        },
        args: command.programArgs,
        terminal: "integrated",
      };
      break;
    }
    case "python":
      plan = {
        ...common,
        type: "debugpy",
        ...(c.pythonModule ? { module: c.pythonModule } : { program: file }),
        ...(c.toolchainPath || c.interpreter ? { python: c.toolchainPath || c.interpreter } : {}),
        args,
        console: "integratedTerminal",
        justMyCode: true,
      };
      break;
    case "node":
      plan = {
        ...common,
        type: "pwa-node",
        ...(c.toolchainPath || c.interpreter ? { runtimeExecutable: c.toolchainPath || c.interpreter } : {}),
        program: file,
        args,
        runtimeArgs: splitArgs(c.vmArgs),
        console: "integratedTerminal",
        skipFiles: ["<node_internals>/**"],
      };
      break;
    case "typescript": {
      const vmArgs = splitArgs(c.vmArgs);
      if (c.interpreter && !c.toolchainPath) {
        plan = {
          ...common,
          type: "pwa-node",
          runtimeExecutable: c.interpreter,
          program: file,
          args,
          runtimeArgs: vmArgs,
          sourceMaps: true,
          console: "integratedTerminal",
          skipFiles: ["<node_internals>/**"],
        };
      } else {
        plan = {
          ...common,
          type: "pwa-node",
          runtimeExecutable: process.platform === "win32" ? "npx.cmd" : "npx",
          runtimeArgs: ["tsx", ...vmArgs],
          program: file,
          args,
          sourceMaps: true,
          console: "integratedTerminal",
          autoAttachChildProcesses: true,
          skipFiles: ["<node_internals>/**"],
        };
      }
      break;
    }
    case "npm": {
      const pm = c.packageManager || "npm";
      const runtimeArgs =
        pm === "yarn"
          ? [c.entry]
          : ["run", c.entry, ...(args.length ? ["--"] : [])];
      plan = {
        ...common,
        type: "pwa-node",
        runtimeExecutable: pmExecutable(pm),
        runtimeArgs,
        args,
        sourceMaps: true,
        console: "integratedTerminal",
        autoAttachChildProcesses: true,
      };
      break;
    }
    case "go":
      plan = {
        ...common,
        type: "go",
        mode: "auto",
        program: resolveGoDebugProgram(c, cwd),
        ...(c.vmArgs.trim() ? { buildFlags: c.vmArgs.trim() } : {}),
        args,
      };
      break;
    default:
      if (!c.debug?.type)
        throw new Error("此类型需要在高级调试配置中指定已安装的调试器");
      plan = common;
  }
  return { ...plan, ...c.debug, name: c.name, __starttoolId: c.id };
}

export const debuggerExtensions: Record<string, string> = {
  java: "vscjava.vscode-java-debug",
  lldb: "vadimcn.vscode-lldb",
  debugpy: "ms-python.debugpy",
  go: "golang.go",
  "pwa-node": "ms-vscode.js-debug",
};
