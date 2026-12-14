import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";

export type Kind =
  | "java"
  | "rust"
  | "python"
  | "node"
  | "typescript"
  | "npm"
  | "go"
  | "shell"
  | "unsupported";

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

export interface RunConfig {
  id: string;
  configKey?: string;
  name: string;
  kind: Kind;
  root: string;
  cwd: string;
  entry: string;
  args: string;
  vmArgs: string;
  env: Record<string, string>;
  envFiles?: string[];
  allowParallel?: boolean;
  framework?: string;
  packageManager?: PackageManager;
  mainClass?: string;
  module?: string;
  activeProfiles?: string;
  goKind?: "FILE" | "DIRECTORY" | "PACKAGE";
  package?: string;
  bin?: string;
  command?: string;
  interpreter?: string;
  toolchainPath?: string;
  javaSdk?: string;
  rustChannel?: string;
  pythonModule?: string;
  source?: string;
  ideaType?: string;
  debug?: Record<string, unknown>;
  unsupportedReason?: string;
}

export interface Entry {
  config: RunConfig;
  file: string;
  line: number;
}

export const VALID_KINDS: readonly Kind[] = [
  "java",
  "rust",
  "python",
  "node",
  "typescript",
  "npm",
  "go",
  "shell",
  "unsupported",
];

export function identity(c: RunConfig): string {
  // Display name, launch arguments and environment are editable, not entry identity.
  const cwd = resolveProjectPath(c.root, c.cwd || ".");
  let target = c.mainClass || "";
  if (c.kind === "rust") target = "";
  else if (c.kind === "python" && c.pythonModule) {
    target = c.pythonModule;
    if (target === "uvicorn") target += ":" + (splitArgs(c.args)[0] || "");
    if (target === "flask")
      target += ":" + (/--app\s+(\S+)/.exec(c.args)?.[1] || "");
  } else if (c.kind === "npm") target = c.entry;
  else if (!target)
    target = resolveProjectPath(
      c.root,
      c.kind === "go" ? path.resolve(cwd, c.entry || ".") : c.entry || ".",
    );
  const parts = [
    path.resolve(c.root),
    c.kind,
    cwd,
    target,
    c.package || "",
    c.bin || "",
    c.kind === "shell" ? c.command || "" : "",
  ];
  if (c.configKey) parts.push(c.configKey);
  return JSON.stringify(parts);
}

export function configId(c: RunConfig): string {
  return createHash("sha256").update(identity(c)).digest("hex").slice(0, 20);
}

export function makeConfig(
  root: string,
  kind: Kind,
  entry: string,
  name: string,
  extra: Partial<RunConfig> = {},
): RunConfig {
  const c: RunConfig = {
    id: "",
    name,
    root,
    kind,
    entry,
    cwd: ".",
    args: "",
    vmArgs: "",
    env: {},
    ...extra,
  };
  c.id = configId(c);
  return c;
}

export function splitArgs(value: string): string[] {
  const result: string[] = [];
  let token = "";
  let quote = "";
  let started = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (
      ch === "\\" &&
      value[i + 1] &&
      (quote === '"'
        ? /["\\]/.test(value[i + 1])
        : !quote && /[\s'"\\]/.test(value[i + 1]))
    ) {
      token += value[++i];
      started = true;
    } else if (quote) {
      if (ch === quote) quote = "";
      else token += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) result.push(token);
      token = "";
      started = false;
    } else {
      token += ch;
      started = true;
    }
  }
  if (quote) throw new Error("启动参数的引号没有闭合");
  if (started) result.push(token);
  return result;
}

export function expandIdeaMacros(root: string, value: string): string {
  let stripped = value.replace(/^file:\/\//i, "");
  // Convert file:///C:/... (Windows URI form) to C:/... while keeping Unix /path intact.
  if (/^\/[A-Za-z]:[\\/]/.test(stripped)) {
    stripped = stripped.slice(1);
  }
  return stripped
    .replace(
      /\$PROJECT_DIR\$|\$MODULE_DIR\$|\$MODULE_WORKING_DIR\$|\$ContentRoot\$|\$ProjectFileDir\$|\$\{workspaceFolder\}/g,
      root,
    )
    .replace(/\$USER_HOME\$/g, os.homedir());
}

export function isPathWithin(child: string, parent: string): boolean {
  const resolvedParent = path.resolve(parent);
  const resolvedChild = path.resolve(child);
  const rel = path.relative(
    process.platform === "win32" ? resolvedParent.toLowerCase() : resolvedParent,
    process.platform === "win32" ? resolvedChild.toLowerCase() : resolvedChild,
  );
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function resolveProjectPath(root: string, value: string): string {
  return path.resolve(root, expandIdeaMacros(root, value));
}

export function parseEnvFile(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const cleaned = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eq = cleaned.indexOf("=");
    if (eq <= 0) continue;
    const key = cleaned.slice(0, eq).trim();
    if (!key || /[=\0\s]/.test(key)) continue;
    let value = cleaned.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === '"') {
        value = value
          .replace(/\\n/g, "\n")
          .replace(/\\r/g, "\r")
          .replace(/\\t/g, "\t")
          .replace(/\\(["\\])/g, "$1");
      }
    }
    env[key] = value;
  }
  return env;
}

export function validate(c: RunConfig): void {
  if (c.javaSdk !== undefined && (typeof c.javaSdk !== "string" || c.javaSdk.includes("\0")))
    throw new Error("Java SDK 必须为 SDK 名称或 JDK 路径");
  if (c.toolchainPath !== undefined && (typeof c.toolchainPath !== "string" || !path.isAbsolute(c.toolchainPath) || c.toolchainPath.includes("\0")))
    throw new Error("工具链路径必须为绝对路径");
  if (typeof c.name !== "string" || !c.name.trim()) throw new Error("请输入配置名称");
  if (!VALID_KINDS.includes(c.kind)) throw new Error("无效的配置类型");
  if (
    typeof c.entry !== "string" ||
    typeof c.cwd !== "string" ||
    typeof c.args !== "string" ||
    typeof c.vmArgs !== "string"
  )
    throw new Error("启动路径和参数必须为字符串");
  if (
    !c.env ||
    typeof c.env !== "object" ||
    Array.isArray(c.env) ||
    Object.entries(c.env).some(
      ([k, v]) => !k || /[=\0]/.test(k) || typeof v !== "string",
    )
  )
    throw new Error("环境变量必须为字符串键值对象");
  if (
    c.envFiles !== undefined &&
    (!Array.isArray(c.envFiles) ||
      c.envFiles.some((f) => typeof f !== "string"))
  )
    throw new Error(".env 文件路径必须为字符串数组");
  if (c.debug && (typeof c.debug !== "object" || Array.isArray(c.debug)))
    throw new Error("调试配置必须为 JSON 对象");
  if (c.configKey !== undefined && (typeof c.configKey !== "string" || !c.configKey))
    throw new Error("无效的配置标识");
  splitArgs(c.args);
  splitArgs(c.vmArgs);
}
