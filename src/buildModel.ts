import { existsSync, statSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { XMLParser } from "fast-xml-parser";
import { parse as parseToml } from "smol-toml";
import { isPathWithin, Kind, PackageManager, splitArgs } from "./model";
import { ProcessPlan, toolchainEnv } from "./launchPlan";

export type BuildKind = "maven" | "gradle" | "go" | "rust" | "npm" | "python" | "dotnet";

export type BuildTaskRole = "compile" | "sync" | "test" | "clean" | "package" | "lifecycle" | "script";

export interface BuildTask {
  id: string;
  label: string;
  description?: string;
  role: BuildTaskRole;
  command: string;
  args: string[];
  skipTestsArgs?: string[];
  usesToolchainBinary?: boolean;
}

export interface BuildPlugin {
  id: string;
  label: string;
  description?: string;
  goals: BuildTask[];
}

export interface BuildDependency {
  name: string;
  version?: string;
  scope?: string;
}

export interface BuildProject {
  id: string;
  name: string;
  kind: BuildKind;
  root: string;
  dir: string;
  file: string;
  relativeDir: string;
  isRoot?: boolean;
  version?: string;
  packageManager?: PackageManager;
  wrapper?: string;
  lifecycles: BuildTask[];
  plugins: BuildPlugin[];
  dependencies: BuildDependency[];
}

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseAttributeValue: false,
  parseTagValue: false,
  processEntities: true,
});

const list = <T = any>(v: T | T[] | null | undefined): T[] =>
  v == null ? [] : Array.isArray(v) ? v : [v];

export const SKIP_DIRS = new Set([
  "node_modules",
  "target",
  ".git",
  ".idea",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".venv",
  "venv",
  ".virtualenv",
  "vendor",
  "__pycache__",
  ".gradle",
  ".mvn",
  ".pytest_cache",
  "bin",
  "obj",
]);

export function shouldSkipBuildPath(filePath: string): boolean {
  const parts = path.normalize(filePath).split(path.sep);
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (SKIP_DIRS.has(seg)) return true;
    if (seg === "mod" && i > 0 && parts[i - 1] === "pkg") return true;
  }
  return false;
}

export function isWithinDir(child: string, parent: string): boolean {
  return isPathWithin(child, parent);
}

function isRegularFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function pmBinary(pm: PackageManager): string {
  if (process.platform === "win32") {
    return pm === "bun" ? "bun.exe" : `${pm}.cmd`;
  }
  return pm;
}

function findWrapper(dir: string, root: string, unixName: string, winName: string): string | undefined {
  let cur = path.resolve(dir);
  const top = path.resolve(root);
  while (isWithinDir(cur, top)) {
    const candidate = path.join(cur, process.platform === "win32" ? winName : unixName);
    if (isRegularFile(candidate)) return candidate;
    const next = path.dirname(cur);
    if (next === cur) break;
    cur = next;
  }
  return undefined;
}

function detectPackageManagerSync(dir: string, root: string): PackageManager {
  let cur = path.resolve(dir);
  const top = path.resolve(root);
  const checks: Array<[string, PackageManager]> = [
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
    ["bun.lockb", "bun"],
    ["bun.lock", "bun"],
    ["package-lock.json", "npm"],
  ];
  while (isWithinDir(cur, top)) {
    for (const [file, pm] of checks) {
      if (isRegularFile(path.join(cur, file))) return pm;
    }
    const next = path.dirname(cur);
    if (next === cur) break;
    cur = next;
  }
  return "npm";
}

function xmlText(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "object") {
    const text = (value as Record<string, unknown>)["#text"];
    return text == null ? "" : String(text).trim();
  }
  return String(value).trim();
}

function resolvePomProps(value: unknown, props: Record<string, string>): string | undefined {
  const raw = xmlText(value);
  if (!raw) return undefined;
  return raw.replace(/\$\{([^}]+)\}/g, (match, key) => props[key] ?? match);
}

function mavenPluginPrefix(artifactId: string): string {
  if (artifactId === "spring-boot-maven-plugin") return "spring-boot";
  if (artifactId.startsWith("maven-") && artifactId.endsWith("-plugin")) {
    return artifactId.slice("maven-".length, -"-plugin".length);
  }
  if (artifactId.endsWith("-maven-plugin")) {
    return artifactId.slice(0, -"-maven-plugin".length);
  }
  return artifactId;
}

const MAVEN_KNOWN_GOALS: Record<string, Array<{ goal: string; desc?: string }>> = {
  "spring-boot": [
    { goal: "spring-boot:run", desc: "启动 Spring Boot" },
    { goal: "spring-boot:repackage", desc: "打包可执行 JAR" },
    { goal: "spring-boot:build-info", desc: "生成构建信息" },
  ],
  compiler: [
    { goal: "compiler:compile", desc: "编译主源码" },
    { goal: "compiler:testCompile", desc: "编译测试源码" },
  ],
  surefire: [{ goal: "surefire:test", desc: "运行单元测试" }],
  dependency: [
    { goal: "dependency:resolve", desc: "解析并下载依赖" },
    { goal: "dependency:tree", desc: "打印依赖树" },
  ],
  resources: [{ goal: "resources:resources", desc: "复制资源文件" }],
  jar: [{ goal: "jar:jar", desc: "构建 JAR 包" }],
  clean: [{ goal: "clean:clean", desc: "清理输出目录" }],
};

function mavenPluginGoals(artifactId: string): Array<{ goal: string; desc?: string }> {
  const prefix = mavenPluginPrefix(artifactId);
  return MAVEN_KNOWN_GOALS[prefix] || [{ goal: `${prefix}:help`, desc: "查看插件目标" }];
}

export function parseMavenPom(
  xml: string,
  file: string,
  root: string,
  hints?: { wrapper?: string | null },
): BuildProject {
  const dir = path.dirname(file);
  const relativeDir = path.relative(root, dir) || ".";
  let projectNode: any = {};
  try {
    const doc = xmlParser.parse(xml);
    projectNode = doc.project || {};
  } catch { /* fallback to directory name */ }

  const props: Record<string, string> = {};
  if (projectNode.properties && typeof projectNode.properties === "object") {
    for (const [k, v] of Object.entries(projectNode.properties)) {
      if (!k.startsWith("@_")) {
        const text = xmlText(v);
        if (text) props[k] = text;
      }
    }
  }
  const parentVersion = resolvePomProps(projectNode.parent?.version, props) || "";
  const parentGroup = resolvePomProps(projectNode.parent?.groupId, props) || "";
  if (parentVersion) props["project.parent.version"] = parentVersion;
  if (parentGroup) props["project.parent.groupId"] = parentGroup;

  const groupId = resolvePomProps(projectNode.groupId, props) || parentGroup;
  const artifactId = resolvePomProps(projectNode.artifactId, props) || path.basename(dir);
  const version = resolvePomProps(projectNode.version, props) || parentVersion;
  const packaging = xmlText(projectNode.packaging) || "jar";
  const modules = list(projectNode.modules?.module).map((m) => xmlText(m)).filter(Boolean);

  if (version) props["project.version"] = version;
  if (groupId) props["project.groupId"] = groupId;

  const wrapper =
    hints && hints.wrapper !== undefined
      ? hints.wrapper || undefined
      : findWrapper(dir, root, "mvnw", "mvnw.cmd");
  const mvnCmd = wrapper || (process.platform === "win32" ? "mvn.cmd" : "mvn");

  const lifecycles: BuildTask[] = [
    { id: "clean", label: "clean", description: "清理 target", role: "clean", command: mvnCmd, args: ["clean"] },
    { id: "validate", label: "validate", description: "校验项目配置", role: "lifecycle", command: mvnCmd, args: ["validate"] },
    { id: "compile", label: "compile", description: "编译主代码", role: "compile", command: mvnCmd, args: ["compile"] },
    { id: "test", label: "test", description: "编译并运行测试", role: "test", command: mvnCmd, args: ["test"] },
    { id: "package", label: "package", description: "打包构建产物", role: "package", command: mvnCmd, args: ["package"], skipTestsArgs: ["-DskipTests"] },
    { id: "verify", label: "verify", description: "校验打包结果", role: "lifecycle", command: mvnCmd, args: ["verify"], skipTestsArgs: ["-DskipTests"] },
    { id: "install", label: "install", description: "安装到本地仓库", role: "package", command: mvnCmd, args: ["install"], skipTestsArgs: ["-DskipTests"] },
    { id: "site", label: "site", description: "生成项目站点文档", role: "lifecycle", command: mvnCmd, args: ["site"] },
    { id: "deploy", label: "deploy", description: "发布到远程仓库", role: "lifecycle", command: mvnCmd, args: ["deploy"], skipTestsArgs: ["-DskipTests"] },
    { id: "sync", label: "dependency:resolve", description: "加载 / 更新 Maven 依赖", role: "sync", command: mvnCmd, args: ["dependency:resolve", "-U"] },
  ];

  const rawPlugins = [
    ...list(projectNode.build?.plugins?.plugin),
    ...list(projectNode.build?.pluginManagement?.plugins?.plugin),
  ];
  const seenPlugins = new Set<string>();
  const plugins: BuildPlugin[] = [];
  for (const p of rawPlugins) {
    const aid = resolvePomProps(p?.artifactId, props) || "";
    if (!aid || !/^[A-Za-z0-9._-]+$/.test(aid) || seenPlugins.has(aid)) continue;
    seenPlugins.add(aid);
    const ver = resolvePomProps(p?.version, props);
    const prefix = mavenPluginPrefix(aid);
    plugins.push({
      id: aid,
      label: prefix,
      description: ver || aid,
      goals: mavenPluginGoals(aid).map((g) => ({
        id: g.goal,
        label: g.goal,
        description: g.desc,
        role: "lifecycle",
        command: mvnCmd,
        args: [g.goal],
      })),
    });
  }

  const dependencies: BuildDependency[] = [];
  for (const dep of list(projectNode.dependencies?.dependency)) {
    const dGroup = resolvePomProps(dep?.groupId, props) || "";
    const dArtifact = resolvePomProps(dep?.artifactId, props) || "";
    if (!dArtifact) continue;
    const dVersion = resolvePomProps(dep?.version, props);
    const dScope = xmlText(dep?.scope) || undefined;
    dependencies.push({
      name: dGroup ? `${dGroup}:${dArtifact}` : dArtifact,
      version: dVersion,
      scope: dScope,
    });
  }

  return {
    id: `maven:${path.resolve(file)}`,
    name: artifactId,
    kind: "maven",
    root,
    dir,
    file,
    relativeDir,
    isRoot: modules.length > 0 || packaging === "pom",
    version: version || undefined,
    wrapper,
    lifecycles,
    plugins,
    dependencies,
  };
}

export function parseGradleBuild(
  text: string,
  file: string,
  root: string,
  hints?: { wrapper?: string | null; isRoot?: boolean },
): BuildProject {
  const dir = path.dirname(file);
  const relativeDir = path.relative(root, dir) || ".";
  const name = path.basename(dir);
  const wrapper =
    hints && hints.wrapper !== undefined
      ? hints.wrapper || undefined
      : findWrapper(dir, root, "gradlew", "gradlew.bat");
  const cmd = wrapper || (process.platform === "win32" ? "gradle.bat" : "gradle");

  const isRoot =
    hints?.isRoot !== undefined
      ? hints.isRoot
      : existsSync(path.join(dir, "settings.gradle")) ||
        existsSync(path.join(dir, "settings.gradle.kts"));
  const hasKotlin = /kotlin|org\.jetbrains\.kotlin/i.test(text);
  const hasJava = /\b(?:java|java-library|application|org\.springframework\.boot)\b/.test(text);
  const compileTarget =
    hasKotlin && !hasJava
      ? { id: "compileKotlin", label: "compileKotlin", description: "编译 Kotlin 源码", args: ["compileKotlin"] }
      : isRoot && !hasJava && !hasKotlin
        ? { id: "assemble", label: "assemble", description: "编译并组装全部模块", args: ["assemble"] }
        : { id: "compileJava", label: "compileJava", description: "编译 Java 源码", args: ["compileJava"] };

  const lifecycles: BuildTask[] = [
    { id: "clean", label: "clean", description: "清理构建产物", role: "clean", command: cmd, args: ["clean"] },
    { id: compileTarget.id, label: compileTarget.label, description: compileTarget.description, role: "compile", command: cmd, args: compileTarget.args },
    { id: "build", label: "build", description: "完整构建并测试", role: "package", command: cmd, args: ["build"], skipTestsArgs: ["-x", "test"] },
    { id: "test", label: "test", description: "运行测试", role: "test", command: cmd, args: ["test"] },
    ...(compileTarget.id !== "assemble"
      ? [{ id: "assemble", label: "assemble", description: "打包构建产物", role: "package" as const, command: cmd, args: ["assemble"] }]
      : []),
    { id: "sync", label: "dependencies", description: "刷新并解析 Gradle 依赖", role: "sync", command: cmd, args: ["dependencies", "--refresh-dependencies"] },
  ];

  const dependencies: BuildDependency[] = [];
  const depRe = /^\s*(implementation|api|compileOnly|runtimeOnly|testImplementation|testRuntimeOnly|annotationProcessor)\s*\(?\s*["']([^"']+)["']\s*\)?/gm;
  let match: RegExpExecArray | null;
  while ((match = depRe.exec(text))) {
    const scope = match[1];
    const coord = match[2];
    const parts = coord.split(":");
    if (parts.length >= 2) {
      dependencies.push({
        name: `${parts[0]}:${parts[1]}`,
        version: parts[2],
        scope,
      });
    }
  }

  return {
    id: `gradle:${path.resolve(file)}`,
    name,
    kind: "gradle",
    root,
    dir,
    file,
    relativeDir,
    isRoot,
    wrapper,
    lifecycles,
    plugins: [],
    dependencies,
  };
}

export function parseGoMod(text: string, file: string, root: string): BuildProject {
  const dir = path.dirname(file);
  const relativeDir = path.relative(root, dir) || ".";
  const modName = /^\s*module\s+(\S+)/m.exec(text)?.[1]?.replace(/^["']|["']$/g, "") || path.basename(dir);
  const goVersion = /^\s*go\s+([\d.]+)/m.exec(text)?.[1];

  const dependencies: BuildDependency[] = [];
  let inRequireBlock = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const isIndirect = /\/\/\s*indirect\b/.test(rawLine);
    const code = rawLine.replace(/\/\/.*$/, "").trim();
    if (!code) continue;
    if (/^require\s*\($/.test(code)) {
      inRequireBlock = true;
      continue;
    }
    if (inRequireBlock && /^\)/.test(code)) {
      inRequireBlock = false;
      continue;
    }
    const reqLine = inRequireBlock
      ? code
      : /^require\s+(.+)$/.exec(code)?.[1]?.trim();
    if (!reqLine) continue;
    const parts = reqLine.split(/\s+/);
    if (parts.length >= 2) {
      dependencies.push({
        name: parts[0],
        version: parts[1],
        scope: isIndirect ? "indirect" : undefined,
      });
    }
  }

  const lifecycles: BuildTask[] = [
    { id: "compile", label: "go build ./...", description: "编译全部 Go 包", role: "compile", command: "go", args: ["build", "./..."], usesToolchainBinary: true },
    { id: "sync", label: "go mod tidy", description: "整理并加载 Go 依赖", role: "sync", command: "go", args: ["mod", "tidy"], usesToolchainBinary: true },
    { id: "download", label: "go mod download", description: "下载全部模块依赖", role: "sync", command: "go", args: ["mod", "download"], usesToolchainBinary: true },
    { id: "test", label: "go test ./...", description: "运行全部 Go 测试", role: "test", command: "go", args: ["test", "./..."], usesToolchainBinary: true },
    { id: "vet", label: "go vet ./...", description: "静态代码检查", role: "lifecycle", command: "go", args: ["vet", "./..."], usesToolchainBinary: true },
  ];

  return {
    id: `go:${path.resolve(file)}`,
    name: modName,
    kind: "go",
    root,
    dir,
    file,
    relativeDir,
    version: goVersion ? `go ${goVersion}` : undefined,
    lifecycles,
    plugins: [],
    dependencies,
  };
}

export function parseCargoToml(text: string, file: string, root: string): BuildProject {
  const dir = path.dirname(file);
  const relativeDir = path.relative(root, dir) || ".";
  let parsed: any = {};
  try {
    parsed = parseToml(text);
  } catch { /* fallback */ }

  const pkg = parsed.package || {};
  const isRoot = !!parsed.workspace;
  const name = String(pkg.name || path.basename(dir));
  const version = typeof pkg.version === "string" ? pkg.version : undefined;

  const dependencies: BuildDependency[] = [];
  const addDeps = (table: any, scope?: string) => {
    if (!table || typeof table !== "object") return;
    for (const [depName, spec] of Object.entries(table)) {
      let ver: string | undefined;
      if (typeof spec === "string") ver = spec;
      else if (spec && typeof spec === "object") {
        const s = spec as Record<string, unknown>;
        if (typeof s.version === "string") ver = s.version;
        else if (s.workspace === true) ver = "workspace";
        else if (typeof s.path === "string") ver = `path:${s.path}`;
        else if (typeof s.git === "string") ver = "git";
      }
      dependencies.push({ name: depName, version: ver, scope });
    }
  };
  addDeps(parsed.dependencies);
  addDeps(parsed["dev-dependencies"], "dev");
  addDeps(parsed["build-dependencies"], "build");
  addDeps(parsed.workspace?.dependencies, "workspace");

  const lifecycles: BuildTask[] = [
    { id: "check", label: "cargo check", description: "快速编译检查", role: "lifecycle", command: "cargo", args: ["check"], usesToolchainBinary: true },
    { id: "compile", label: "cargo build", description: "Debug 编译", role: "compile", command: "cargo", args: ["build"], usesToolchainBinary: true },
    { id: "release", label: "cargo build --release", description: "Release 优化编译", role: "package", command: "cargo", args: ["build", "--release"], usesToolchainBinary: true },
    { id: "sync", label: "cargo fetch", description: "拉取 / 加载 Cargo 依赖", role: "sync", command: "cargo", args: ["fetch"], usesToolchainBinary: true },
    { id: "test", label: "cargo test", description: "运行 Cargo 测试", role: "test", command: "cargo", args: ["test"], usesToolchainBinary: true },
    { id: "clean", label: "cargo clean", description: "清理 target 目录", role: "clean", command: "cargo", args: ["clean"], usesToolchainBinary: true },
  ];

  return {
    id: `rust:${path.resolve(file)}`,
    name,
    kind: "rust",
    root,
    dir,
    file,
    relativeDir,
    isRoot,
    version,
    lifecycles,
    plugins: [],
    dependencies,
  };
}

export function parsePackageJsonBuild(
  text: string,
  file: string,
  root: string,
  packageManager?: PackageManager,
  hints?: { hasTsConfig?: boolean },
): BuildProject {
  const dir = path.dirname(file);
  const relativeDir = path.relative(root, dir) || ".";
  const pm = packageManager || detectPackageManagerSync(dir, root);
  const cmd = pmBinary(pm);

  let pkg: any = {};
  try {
    pkg = JSON.parse(text);
  } catch { /* fallback */ }

  const name = String(pkg.name || path.basename(dir));
  const version = typeof pkg.version === "string" ? pkg.version : undefined;
  const scripts: Record<string, string> =
    pkg.scripts && typeof pkg.scripts === "object"
      ? Object.fromEntries(
          Object.entries(pkg.scripts).filter(([, v]) => typeof v === "string") as Array<[string, string]>,
        )
      : {};

  const scriptArgs = (scriptName: string) => ["run", scriptName];

  const lifecycles: BuildTask[] = [
    { id: "sync", label: `${pm} install`, description: "安装 / 加载前端依赖", role: "sync", command: cmd, args: ["install"] },
  ];

  const lifecycleOrder: Array<[string, BuildTaskRole, string]> = [
    ["build", "compile", "构建 / 编译项目"],
    ["compile", "compile", "编译项目"],
    ["typecheck", "compile", "TypeScript 类型检查"],
    ["check", "compile", "类型 / 静态检查"],
    ["lint", "lifecycle", "代码规范检查"],
    ["test", "test", "运行测试"],
  ];
  let hasCompile = false;
  for (const [scriptName, role, desc] of lifecycleOrder) {
    if (scripts[scriptName]) {
      if (role === "compile") hasCompile = true;
      lifecycles.push({
        id: `script:${scriptName}`,
        label: scriptName,
        description: `${desc} (${scripts[scriptName]})`,
        role,
        command: cmd,
        args: scriptArgs(scriptName),
      });
    }
  }
  const hasTsConfig =
    hints?.hasTsConfig !== undefined
      ? hints.hasTsConfig
      : existsSync(path.join(dir, "tsconfig.json"));
  if (!hasCompile && hasTsConfig) {
    lifecycles.push({
      id: "tsc-check",
      label: "tsc --noEmit",
      description: "TypeScript 编译检查",
      role: "compile",
      command: process.platform === "win32" ? "npx.cmd" : "npx",
      args: ["tsc", "--noEmit"],
    });
  }

  const allScriptTasks: BuildTask[] = Object.entries(scripts).map(([scriptName, body]) => ({
    id: `script:${scriptName}`,
    label: scriptName,
    description: body,
    role: "script",
    command: cmd,
    args: scriptArgs(scriptName),
  }));

  const plugins: BuildPlugin[] = allScriptTasks.length
    ? [{ id: "scripts", label: "scripts", description: `${allScriptTasks.length} 个脚本`, goals: allScriptTasks }]
    : [];

  const dependencies: BuildDependency[] = [];
  if (pkg.dependencies && typeof pkg.dependencies === "object") {
    for (const [k, v] of Object.entries(pkg.dependencies)) {
      dependencies.push({ name: k, version: String(v) });
    }
  }
  if (pkg.devDependencies && typeof pkg.devDependencies === "object") {
    for (const [k, v] of Object.entries(pkg.devDependencies)) {
      dependencies.push({ name: k, version: String(v), scope: "dev" });
    }
  }

  return {
    id: `npm:${path.resolve(file)}`,
    name,
    kind: "npm",
    root,
    dir,
    file,
    relativeDir,
    isRoot: !!pkg.workspaces,
    version,
    packageManager: pm,
    lifecycles,
    plugins,
    dependencies,
  };
}

function parsePythonDepSpec(spec: string): BuildDependency | undefined {
  const cleaned = spec.split("#")[0].split(";")[0].trim();
  if (!cleaned || cleaned.startsWith("-")) return undefined;
  const match = /^([A-Za-z0-9_.\-]+(?:\[[^\]]+\])?)\s*(.*)$/.exec(cleaned);
  if (!match) return undefined;
  return { name: match[1], version: match[2]?.trim() || undefined };
}

export function parsePythonBuild(
  root: string,
  dir: string,
  opts: {
    pyprojectText?: string;
    pyprojectFile?: string;
    requirementsText?: string;
    requirementsFile?: string;
    hasUvLock?: boolean;
    hasPoetryLock?: boolean;
  },
): BuildProject {
  const relativeDir = path.relative(root, dir) || ".";
  const file = opts.pyprojectFile || opts.requirementsFile || path.join(dir, "pyproject.toml");
  let name = path.basename(dir);
  let version: string | undefined;
  const dependencies: BuildDependency[] = [];
  const seen = new Set<string>();
  const addDep = (dep?: BuildDependency, scope?: string) => {
    if (!dep || seen.has(`${dep.name}:${scope || ""}`)) return;
    seen.add(`${dep.name}:${scope || ""}`);
    dependencies.push(scope ? { ...dep, scope } : dep);
  };

  if (opts.pyprojectText) {
    try {
      const toml: any = parseToml(opts.pyprojectText);
      if (toml.project?.name) name = String(toml.project.name);
      else if (toml.tool?.poetry?.name) name = String(toml.tool.poetry.name);
      if (toml.project?.version) version = String(toml.project.version);
      else if (toml.tool?.poetry?.version) version = String(toml.tool.poetry.version);

      for (const spec of list(toml.project?.dependencies)) {
        if (typeof spec === "string") addDep(parsePythonDepSpec(spec));
      }
      if (toml.project?.["optional-dependencies"] && typeof toml.project["optional-dependencies"] === "object") {
        for (const [group, specs] of Object.entries(toml.project["optional-dependencies"])) {
          for (const spec of list(specs)) {
            if (typeof spec === "string") addDep(parsePythonDepSpec(spec), group);
          }
        }
      }
      if (toml.tool?.poetry?.dependencies && typeof toml.tool.poetry.dependencies === "object") {
        for (const [depName, spec] of Object.entries(toml.tool.poetry.dependencies)) {
          if (depName === "python") continue;
          const ver = typeof spec === "string" ? spec : typeof (spec as any)?.version === "string" ? (spec as any).version : undefined;
          addDep({ name: depName, version: ver });
        }
      }
    } catch { /* fallback */ }
  }

  if (opts.requirementsText) {
    for (const line of opts.requirementsText.split(/\r?\n/)) {
      addDep(parsePythonDepSpec(line));
    }
  }

  const hasUvLock =
    opts.hasUvLock !== undefined ? opts.hasUvLock : existsSync(path.join(dir, "uv.lock"));
  const hasPoetryLock =
    opts.hasPoetryLock !== undefined ? opts.hasPoetryLock : existsSync(path.join(dir, "poetry.lock"));

  const syncTask: BuildTask = hasUvLock
    ? { id: "sync", label: "uv sync", description: "使用 uv 同步依赖", role: "sync", command: "uv", args: ["sync"] }
    : hasPoetryLock
      ? { id: "sync", label: "poetry install", description: "使用 Poetry 安装依赖", role: "sync", command: "poetry", args: ["install"] }
      : opts.requirementsFile
        ? { id: "sync", label: "pip install -r requirements.txt", description: "安装 requirements.txt 依赖", role: "sync", command: "python3", args: ["-m", "pip", "install", "-r", path.basename(opts.requirementsFile)], usesToolchainBinary: true }
        : { id: "sync", label: "pip install -e .", description: "安装项目与依赖", role: "sync", command: "python3", args: ["-m", "pip", "install", "-e", "."], usesToolchainBinary: true };

  const lifecycles: BuildTask[] = [
    syncTask,
    { id: "compile", label: "python -m compileall", description: "语法与字节码编译检查", role: "compile", command: "python3", args: ["-m", "compileall", "-q", "-x", "(/|\\\\)(\\.venv|venv|\\.virtualenv|__pycache__|\\.git|node_modules|build|dist)(/|\\\\|$)", "."], usesToolchainBinary: true },
    { id: "test", label: "pytest", description: "运行 Python 测试", role: "test", command: "python3", args: ["-m", "pytest"], usesToolchainBinary: true },
  ];

  return {
    id: `python:${path.resolve(dir)}`,
    name,
    kind: "python",
    root,
    dir,
    file,
    relativeDir,
    version,
    lifecycles,
    plugins: [],
    dependencies,
  };
}

const DOTNET_PROJECT_RE = /\.(?:csproj|fsproj|vbproj)$/i;
const DOTNET_SOLUTION_RE = /\.(?:sln|slnx)$/i;
const DOTNET_CMD = process.platform === "win32" ? "dotnet.exe" : "dotnet";

function dotnetLifecycles(target: string): BuildTask[] {
  return [
    { id: "restore", label: "dotnet restore", description: "还原 NuGet 依赖", role: "sync", command: DOTNET_CMD, args: ["restore", target] },
    { id: "compile", label: "dotnet build", description: "编译 .NET 项目", role: "compile", command: DOTNET_CMD, args: ["build", target] },
    { id: "test", label: "dotnet test", description: "运行 .NET 测试", role: "test", command: DOTNET_CMD, args: ["test", target] },
    { id: "publish", label: "dotnet publish", description: "发布 Release 产物", role: "package", command: DOTNET_CMD, args: ["publish", target, "-c", "Release"] },
    { id: "clean", label: "dotnet clean", description: "清理构建输出", role: "clean", command: DOTNET_CMD, args: ["clean", target] },
  ];
}

/** 解析 .csproj / .fsproj / .vbproj，提取目标框架、NuGet 与项目引用以及常用 dotnet 任务。 */
export function parseDotnetProject(xml: string, file: string, root: string): BuildProject {
  const dir = path.dirname(file);
  const relativeDir = path.relative(root, dir) || ".";
  const fallbackName = path.basename(file, path.extname(file));
  let projectNode: any = {};
  try {
    const doc = xmlParser.parse(xml);
    projectNode = doc.Project || doc.project || {};
  } catch {
    /* fallback to file name */
  }

  const props = new Map<string, string>();
  for (const group of list(projectNode.PropertyGroup)) {
    if (!group || typeof group !== "object") continue;
    for (const [key, value] of Object.entries(group)) {
      if (key.startsWith("@_")) continue;
      const text = xmlText(value);
      if (text && !props.has(key.toLowerCase())) props.set(key.toLowerCase(), text);
    }
  }
  const prop = (...names: string[]): string | undefined => {
    for (const name of names) {
      const value = props.get(name.toLowerCase());
      if (value) return value;
    }
    return undefined;
  };

  const name = prop("AssemblyName") || fallbackName;
  const version = prop("Version") || prop("TargetFramework") || prop("TargetFrameworks");
  const dependencies: BuildDependency[] = [];
  const seen = new Set<string>();
  const addDep = (dep: BuildDependency): void => {
    const key = `${dep.scope || ""}:${dep.name}:${dep.version || ""}`;
    if (!dep.name || seen.has(key)) return;
    seen.add(key);
    dependencies.push(dep);
  };

  for (const group of list(projectNode.ItemGroup)) {
    if (!group || typeof group !== "object") continue;
    for (const raw of list(group.PackageReference)) {
      const include = xmlText(raw?.["@_Include"]) || xmlText(raw?.["@_Update"]);
      if (!include || include.includes("$(")) continue;
      const depVersion = xmlText(raw?.["@_Version"]) || xmlText(raw?.Version) || xmlText(raw?.VersionOverride) || undefined;
      addDep({ name: include, version: depVersion, scope: "nuget" });
    }
    for (const raw of list(group.ProjectReference)) {
      const include = xmlText(raw?.["@_Include"]);
      if (!include) continue;
      addDep({ name: include.replace(/\\/g, "/"), scope: "project" });
    }
  }

  const target = path.basename(file);
  return {
    id: `dotnet:${path.resolve(file)}`,
    name,
    kind: "dotnet",
    root,
    dir,
    file,
    relativeDir,
    version: version || undefined,
    lifecycles: dotnetLifecycles(target),
    plugins: [],
    dependencies,
  };
}

/** 解析 .sln / .slnx 解决方案文件，列出解决方案下的项目并生成 dotnet 构建任务。 */
export function parseDotnetSolution(text: string, file: string, root: string): BuildProject {
  const dir = path.dirname(file);
  const relativeDir = path.relative(root, dir) || ".";
  const name = path.basename(file, path.extname(file));
  const dependencies: BuildDependency[] = [];
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^Project\([^)]*\)\s*=\s*"([^"]+)"\s*,\s*"([^"]+)"/.exec(line);
    if (!match) continue;
    const projName = match[1].trim();
    const projPath = match[2].replace(/\\/g, "/");
    if (!DOTNET_PROJECT_RE.test(projPath)) continue;
    if (seen.has(projPath)) continue;
    seen.add(projPath);
    dependencies.push({ name: projName, scope: "project" });
  }
  const target = path.basename(file);
  return {
    id: `dotnet:${path.resolve(file)}`,
    name,
    kind: "dotnet",
    root,
    dir,
    file,
    relativeDir,
    isRoot: true,
    lifecycles: dotnetLifecycles(target),
    plugins: [],
    dependencies,
  };
}

const MAX_BUILD_PROJECTS = 300;
const BUILD_SCAN_CONCURRENCY = 16;

interface InheritedBuildHints {
  mvnWrapper?: string;
  gradleWrapper?: string;
  packageManager?: PackageManager;
}

function detectPmInSet(fileNames: Set<string>): PackageManager | undefined {
  if (fileNames.has("pnpm-lock.yaml")) return "pnpm";
  if (fileNames.has("yarn.lock")) return "yarn";
  if (fileNames.has("bun.lockb") || fileNames.has("bun.lock")) return "bun";
  if (fileNames.has("package-lock.json")) return "npm";
  return undefined;
}

export async function discoverBuildProjects(roots: string[], maxDepth = 4): Promise<BuildProject[]> {
  const out: BuildProject[] = [];
  const mvnWin = process.platform === "win32" ? "mvnw.cmd" : "mvnw";
  const gradleWin = process.platform === "win32" ? "gradlew.bat" : "gradlew";

  interface QueueItem {
    root: string;
    dir: string;
    depth: number;
    inherited: InheritedBuildHints;
  }

  const queue: QueueItem[] = roots.map((root) => ({
    root,
    dir: root,
    depth: 0,
    inherited: {},
  }));
  let cursor = 0;

  const processItem = async (item: QueueItem): Promise<void> => {
    if (out.length >= MAX_BUILD_PROJECTS || item.depth > maxDepth) return;
    const { root, dir, depth, inherited } = item;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    const fileNames = new Set(entries.filter((e) => e.isFile()).map((e) => e.name));

    const mvnWrapper = fileNames.has(mvnWin) ? path.join(dir, mvnWin) : inherited.mvnWrapper;
    const gradleWrapper = fileNames.has(gradleWin) ? path.join(dir, gradleWin) : inherited.gradleWrapper;
    const packageManager = detectPmInSet(fileNames) ?? inherited.packageManager;

    if (fileNames.has("pom.xml") && out.length < MAX_BUILD_PROJECTS) {
      const file = path.join(dir, "pom.xml");
      const xml = await fs.readFile(file, "utf8").catch(() => "");
      if (xml) out.push(parseMavenPom(xml, file, root, { wrapper: mvnWrapper ?? null }));
    }
    const gradleName = fileNames.has("build.gradle.kts")
      ? "build.gradle.kts"
      : fileNames.has("build.gradle")
        ? "build.gradle"
        : undefined;
    if (gradleName && out.length < MAX_BUILD_PROJECTS) {
      const file = path.join(dir, gradleName);
      const text = await fs.readFile(file, "utf8").catch(() => undefined);
      if (text !== undefined) {
        out.push(
          parseGradleBuild(text, file, root, {
            wrapper: gradleWrapper ?? null,
            isRoot: fileNames.has("settings.gradle") || fileNames.has("settings.gradle.kts"),
          }),
        );
      }
    }
    if (fileNames.has("go.mod") && out.length < MAX_BUILD_PROJECTS) {
      const file = path.join(dir, "go.mod");
      const text = await fs.readFile(file, "utf8").catch(() => "");
      if (text) out.push(parseGoMod(text, file, root));
    }
    if (fileNames.has("Cargo.toml") && out.length < MAX_BUILD_PROJECTS) {
      const file = path.join(dir, "Cargo.toml");
      const text = await fs.readFile(file, "utf8").catch(() => "");
      if (text) out.push(parseCargoToml(text, file, root));
    }
    if (fileNames.has("package.json") && out.length < MAX_BUILD_PROJECTS) {
      const file = path.join(dir, "package.json");
      const text = await fs.readFile(file, "utf8").catch(() => "");
      if (text) {
        out.push(
          parsePackageJsonBuild(text, file, root, packageManager ?? "npm", {
            hasTsConfig: fileNames.has("tsconfig.json"),
          }),
        );
      }
    }
    if ((fileNames.has("pyproject.toml") || fileNames.has("requirements.txt")) && out.length < MAX_BUILD_PROJECTS) {
      const pyprojectFile = fileNames.has("pyproject.toml") ? path.join(dir, "pyproject.toml") : undefined;
      const requirementsFile = fileNames.has("requirements.txt") ? path.join(dir, "requirements.txt") : undefined;
      const [pyprojectText, requirementsText] = await Promise.all([
        pyprojectFile ? fs.readFile(pyprojectFile, "utf8").catch(() => undefined) : Promise.resolve(undefined),
        requirementsFile ? fs.readFile(requirementsFile, "utf8").catch(() => undefined) : Promise.resolve(undefined),
      ]);
      out.push(
        parsePythonBuild(root, dir, {
          pyprojectFile,
          pyprojectText,
          requirementsFile,
          requirementsText,
          hasUvLock: fileNames.has("uv.lock"),
          hasPoetryLock: fileNames.has("poetry.lock"),
        }),
      );
    }

    // .NET：解决方案与项目文件；每个项目文件单独成块，解决方案作为根模块汇总
    const dotnetFiles = entries
      .filter((e) => e.isFile() && (DOTNET_SOLUTION_RE.test(e.name) || DOTNET_PROJECT_RE.test(e.name)))
      .map((e) => e.name)
      .sort((a, b) => {
        const aSln = DOTNET_SOLUTION_RE.test(a) ? 0 : 1;
        const bSln = DOTNET_SOLUTION_RE.test(b) ? 0 : 1;
        return aSln - bSln || a.localeCompare(b);
      });
    for (const name of dotnetFiles) {
      if (out.length >= MAX_BUILD_PROJECTS) break;
      const file = path.join(dir, name);
      const text = await fs.readFile(file, "utf8").catch(() => "");
      if (!text) continue;
      out.push(
        DOTNET_SOLUTION_RE.test(name)
          ? parseDotnetSolution(text, file, root)
          : parseDotnetProject(text, file, root),
      );
    }

    const hadManifest =
      fileNames.has("pom.xml") ||
      Boolean(gradleName) ||
      fileNames.has("go.mod") ||
      fileNames.has("Cargo.toml") ||
      fileNames.has("package.json") ||
      fileNames.has("pyproject.toml") ||
      fileNames.has("requirements.txt");

    if (depth === maxDepth || out.length >= MAX_BUILD_PROJECTS) return;
    const nextInherited: InheritedBuildHints = { mvnWrapper, gradleWrapper, packageManager };
    const dirBase = path.basename(dir);
    for (const e of entries) {
      if (!e.isDirectory() || SKIP_DIRS.has(e.name) || e.name.startsWith(".")) continue;
      if (e.name === "mod" && dirBase === "pkg") continue;
      if (hadManifest && NON_MANIFEST_SUBDIRS.has(e.name)) continue;
      queue.push({ root, dir: path.join(dir, e.name), depth: depth + 1, inherited: nextInherited });
    }
  };

  // Bounded worker pool prevents EMFILE and CPU spikes on deep monorepos.
  let active = 0;
  await new Promise<void>((resolve) => {
    const pump = () => {
      while (active < BUILD_SCAN_CONCURRENCY && cursor < queue.length && out.length < MAX_BUILD_PROJECTS) {
        const next = queue[cursor++];
        active++;
        void processItem(next).finally(() => {
          active--;
          if (cursor >= queue.length && active === 0) resolve();
          else pump();
        });
      }
      if (active === 0) resolve();
    };
    pump();
  });

  const collator = new Intl.Collator();
  return out.sort((a, b) => {
    const aRoot = a.relativeDir === "." ? 0 : 1;
    const bRoot = b.relativeDir === "." ? 0 : 1;
    return aRoot - bRoot || collator.compare(a.relativeDir, b.relativeDir) || collator.compare(a.name, b.name);
  });
}

const NON_MANIFEST_SUBDIRS = new Set([
  "src",
  "test",
  "tests",
  "__tests__",
  "resources",
  "assets",
  "public",
  "static",
  "docs",
]);

const CUSTOM_COMMAND_PREFIXES = new Set([
  "mvn", "mvn.cmd", "mvnw", "mvnw.cmd",
  "gradle", "gradle.bat", "gradlew", "gradlew.bat",
  "go", "go.exe", "cargo", "cargo.exe",
  "npm", "npm.cmd", "pnpm", "pnpm.cmd", "yarn", "yarn.cmd", "bun", "bun.exe",
  "python", "python.exe", "python3", "python3.exe",
  "pip", "pip.exe", "pip3", "pip3.exe", "uv", "uv.exe", "poetry", "poetry.exe",
  "dotnet", "dotnet.exe",
]);

export function buildKindToRunKind(kind: BuildKind): Kind {
  if (kind === "maven" || kind === "gradle") return "java";
  if (kind === "dotnet") return "shell";
  return kind;
}

export function defaultCompileTask(project: BuildProject): BuildTask | undefined {
  return (
    project.lifecycles.find((t) => t.role === "compile") ||
    project.lifecycles.find((t) => t.role === "package") ||
    project.lifecycles[0]
  );
}

export function defaultSyncTask(project: BuildProject): BuildTask | undefined {
  return project.lifecycles.find((t) => t.role === "sync");
}

export function buildTaskCommand(
  project: BuildProject,
  task: BuildTask,
  options: { skipTests?: boolean; toolchainPath?: string; python?: string } = {},
): ProcessPlan {
  const runKind = buildKindToRunKind(project.kind);
  const env = options.toolchainPath
    ? toolchainEnv(
        {
          id: "",
          name: project.name,
          kind: runKind,
          root: project.root,
          cwd: project.dir,
          entry: "",
          args: "",
          vmArgs: "",
          env: {},
          toolchainPath: options.toolchainPath,
        },
        {},
      )
    : {};

  let executable = task.command;
  if (task.usesToolchainBinary) {
    if (options.toolchainPath) executable = options.toolchainPath;
    else if (project.kind === "python" && options.python) executable = options.python;
  }

  const args = [
    ...task.args,
    ...(options.skipTests && task.skipTestsArgs ? task.skipTestsArgs : []),
  ];

  return { executable, args, cwd: project.dir, env };
}

export function buildCustomCommandPlan(
  project: BuildProject,
  rawInput: string,
  options: { toolchainPath?: string; python?: string } = {},
): ProcessPlan {
  const tokens = splitArgs(rawInput.trim());
  if (!tokens.length) throw new Error("请输入要执行的构建命令或目标");
  const defaultBin =
    project.kind === "maven"
      ? project.wrapper || (process.platform === "win32" ? "mvn.cmd" : "mvn")
      : project.kind === "gradle"
        ? project.wrapper || (process.platform === "win32" ? "gradle.bat" : "gradle")
        : project.kind === "go"
          ? "go"
          : project.kind === "rust"
            ? "cargo"
            : project.kind === "npm"
              ? pmBinary(project.packageManager || "npm")
              : project.kind === "dotnet"
                ? DOTNET_CMD
                : "python3";

  const firstToken = tokens[0];
  const firstLower = path.basename(firstToken).toLowerCase();
  const usesOwnCommand = CUSTOM_COMMAND_PREFIXES.has(firstLower);
  let command = usesOwnCommand ? firstToken : defaultBin;
  const args = usesOwnCommand ? tokens.slice(1) : tokens;
  if (usesOwnCommand && !/[\\/]/.test(firstToken)) {
    if (firstLower === "mvnw" || firstLower === "mvnw.cmd") {
      command = project.wrapper || (process.platform === "win32" ? firstToken : `./${firstToken}`);
    } else if (firstLower === "gradlew" || firstLower === "gradlew.bat") {
      command = project.wrapper || (process.platform === "win32" ? firstToken : `./${firstToken}`);
    }
  }
  const cmdBaseLower = path.basename(command).toLowerCase();
  const usesToolchainBinary =
    (project.kind === "go" && (cmdBaseLower === "go" || cmdBaseLower === "go.exe")) ||
    (project.kind === "rust" && (cmdBaseLower === "cargo" || cmdBaseLower === "cargo.exe")) ||
    (project.kind === "python" &&
      ["python", "python.exe", "python3", "python3.exe"].includes(cmdBaseLower));

  return buildTaskCommand(
    project,
    { id: "custom", label: rawInput.trim(), role: "lifecycle", command, args, usesToolchainBinary },
    options,
  );
}
