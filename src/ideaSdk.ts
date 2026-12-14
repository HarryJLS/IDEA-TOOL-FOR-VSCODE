import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { XMLParser } from "fast-xml-parser";
import { expandIdeaMacros, isPathWithin, RunConfig } from "./model";
import { resolveToolchain, ToolchainCandidate, ToolchainKind } from "./toolchains";
import { resolveJavaRuntime } from "./javaSdk";
import { cargoRunCommand } from "./cargoCommand";

let registeredSdkCache: {
  ts: number;
  data: { sdks: IdeaRegisteredSdk[]; candidates: ToolchainCandidate[] };
} | undefined;
const SDK_CACHE_TTL_MS = 15_000;

export function clearIdeaSdkCache(): void {
  registeredSdkCache = undefined;
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseAttributeValue: false,
  parseTagValue: false,
  processEntities: true,
});
const list = (value: any): any[] =>
  value == null ? [] : Array.isArray(value) ? value : [value];

export interface IdeaRegisteredSdk {
  kind: ToolchainKind;
  name: string;
  home: string;
  version: string;
  source: string;
}

export interface ProjectSdks {
  root: string;
  java: { name?: string; languageLevel?: string; modules: Record<string, string> };
  go: { goroot?: string; sdkName?: string; goModVersion?: string; modules: Record<string, string> };
  python: { sdkName?: string; modules: Record<string, string> };
  node: { interpreter?: string };
  rust: { toolchainHome?: string; channel?: string };
}

function expandHomeUrl(raw: string, home: string): string {
  let stripped = raw.trim().replace(/^file:\/\//i, "");
  if (/^\/[A-Za-z]:[\\/]/.test(stripped)) stripped = stripped.slice(1);
  return stripped.replace(/\$USER_HOME\$/g, home);
}

export function readGoSdkList(xml: string, home = os.homedir()): string[] {
  const doc = parser.parse(xml);
  const urls: string[] = [];
  for (const component of list(doc.application?.component)) {
    if (component["@_name"] !== "GoSdkList") continue;
    const rawOptions = [
      ...list(component["sdk-url"]?.set?.option),
      ...list(component["sdk-url"]?.option),
      ...list(component.option),
    ];
    for (const option of rawOptions) {
      const value = option?.["@_value"];
      if (typeof value !== "string" || !value.trim()) continue;
      const expanded = expandHomeUrl(value, home);
      if (path.isAbsolute(expanded)) urls.push(path.normalize(expanded));
    }
  }
  return Array.from(new Set(urls));
}

export function readIdeaJdkTable(
  xml: string,
  home = os.homedir(),
  source = "IDEA",
): IdeaRegisteredSdk[] {
  const doc = parser.parse(xml);
  const typeMap: Record<string, ToolchainKind> = {
    JavaSDK: "java",
    "Go SDK": "go",
    "Python SDK": "python",
  };
  return list(doc.application?.component)
    .filter((component) => component["@_name"] === "ProjectJdkTable")
    .flatMap((component) => list(component.jdk))
    .map((sdk) => {
      const kind = typeMap[String(sdk.type?.["@_value"] || "")];
      const name = String(sdk.name?.["@_value"] || "");
      const homePath = expandHomeUrl(String(sdk.homePath?.["@_value"] || ""), home);
      const version = String(sdk.version?.["@_value"] || "");
      return kind && name && path.isAbsolute(homePath)
        ? { kind, name, home: path.normalize(homePath), version, source }
        : undefined;
    })
    .filter((item): item is IdeaRegisteredSdk => !!item);
}

export function readIdeaNodeInterpreters(xml: string, home = os.homedir()): string[] {
  const doc = parser.parse(xml);
  const paths: string[] = [];
  for (const component of list(doc.application?.component)) {
    if (component["@_name"] !== "NodeJsLocalInterpreterManager") continue;
    for (const entry of list(component["local-interpreter"])) {
      const raw = entry?.["@_path"];
      if (typeof raw !== "string" || !raw.trim()) continue;
      const expanded = expandHomeUrl(raw, home);
      if (path.isAbsolute(expanded)) paths.push(path.normalize(expanded));
    }
  }
  return Array.from(new Set(paths));
}

export function readIdeaPySdkBase(xml: string, home = os.homedir()): string[] {
  const doc = parser.parse(xml);
  const paths: string[] = [];
  for (const component of list(doc.application?.component)) {
    if (component["@_name"] !== "PySdkSettings") continue;
    for (const option of list(component.option)) {
      if (option?.["@_name"] !== "PREFERRED_VIRTUALENV_BASE_SDK") continue;
      const raw = option["@_value"];
      if (typeof raw !== "string" || !raw.trim()) continue;
      const expanded = expandHomeUrl(raw, home);
      if (path.isAbsolute(expanded)) paths.push(path.normalize(expanded));
    }
  }
  return Array.from(new Set(paths));
}

function defaultJetBrainsRoots(home: string): string[] {
  return [
    path.join(home, "Library", "Application Support", "JetBrains"),
    path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "JetBrains"),
    path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "JetBrains"),
  ];
}

async function listJetBrainsOptionDirs(options: { home?: string; configRoots?: string[] } = {}): Promise<Array<{ ide: string; dir: string }>> {
  const home = options.home ?? os.homedir();
  const roots = options.configRoots ?? defaultJetBrainsRoots(home);
  const dirs: Array<{ ide: string; dir: string }> = [];
  for (const root of new Set(roots)) {
    const entries = await fs.readdir(root).catch(() => [] as string[]);
    for (const entry of entries
      .filter((name) => /^(IntelliJIdea|IdeaIC|GoLand|RustRover|PyCharm|WebStorm)/.test(name))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))) {
      dirs.push({ ide: entry, dir: path.join(root, entry, "options") });
    }
  }
  return dirs;
}

export async function readAllIdeaRegisteredSdks(
  options: { home?: string; configRoots?: string[] } = {},
): Promise<{
  sdks: IdeaRegisteredSdk[];
  candidates: ToolchainCandidate[];
}> {
  const useDefaultCache = !options.home && !options.configRoots;
  if (
    useDefaultCache &&
    registeredSdkCache &&
    Date.now() - registeredSdkCache.ts < SDK_CACHE_TTL_MS
  ) {
    return registeredSdkCache.data;
  }
  const home = options.home ?? os.homedir();
  const optionDirs = await listJetBrainsOptionDirs(options);
  const sdks: IdeaRegisteredSdk[] = [];
  const candidates: ToolchainCandidate[] = [];
  const seenSdkKeys = new Set<string>();

  for (const { ide, dir } of optionDirs) {
    // 1. jdk.table.xml (Java / Go / Python SDKs)
    try {
      const xml = await fs.readFile(path.join(dir, "jdk.table.xml"), "utf8");
      const label = ide.startsWith("PyCharm")
        ? "PyCharm SDK"
        : ide.startsWith("GoLand")
          ? "GoLand SDK"
          : "IDEA SDK";
      for (const sdk of readIdeaJdkTable(xml, home, label)) {
        const key = `${sdk.kind}:${sdk.name}`;
        if (!seenSdkKeys.has(key)) {
          seenSdkKeys.add(key);
          sdks.push(sdk);
        }
        if (sdk.kind !== "java") {
          candidates.push({
            kind: sdk.kind,
            path: sdk.home,
            source: label,
            sdkName: sdk.name,
          });
        }
      }
    } catch { /* optional file */ }

    // 2. go.sdk.xml (GoLand SDK list)
    try {
      const xml = await fs.readFile(path.join(dir, "go.sdk.xml"), "utf8");
      for (const sdkPath of readGoSdkList(xml, home)) {
        candidates.push({ kind: "go", path: sdkPath, source: "GoLand SDK" });
      }
    } catch { /* optional file */ }

    // 3. nodejs.xml (WebStorm / IDEA Node interpreters)
    try {
      const xml = await fs.readFile(path.join(dir, "nodejs.xml"), "utf8");
      const label = ide.startsWith("WebStorm") ? "WebStorm Node" : "IDEA Node";
      for (const nodePath of readIdeaNodeInterpreters(xml, home)) {
        candidates.push({ kind: "node", path: nodePath, source: label });
      }
    } catch { /* optional file */ }

    // 4. pySdk.xml (PyCharm preferred base SDK)
    try {
      const xml = await fs.readFile(path.join(dir, "pySdk.xml"), "utf8");
      for (const pyPath of readIdeaPySdkBase(xml, home)) {
        candidates.push({ kind: "python", path: pyPath, source: "PyCharm SDK" });
      }
    } catch { /* optional file */ }
  }

  const data = { sdks, candidates };
  if (useDefaultCache) registeredSdkCache = { ts: Date.now(), data };
  return data;
}

function readNodeInterpreterFromProperties(component: any, root: string): string | undefined {
  for (const prop of list(component?.property)) {
    if (prop?.["@_name"] === "nodejs_interpreter_path" && typeof prop["@_value"] === "string") {
      const val = prop["@_value"].trim();
      if (val && val !== "project") return expandIdeaMacros(root, val);
    }
  }
  const text = typeof component === "string" ? component : component?.["#text"];
  if (typeof text === "string" && text.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      const val = parsed?.keyToString?.nodejs_interpreter_path;
      if (typeof val === "string" && val.trim() && val.trim() !== "project") {
        return expandIdeaMacros(root, val.trim());
      }
    } catch { /* ignore non-JSON PropertiesComponent */ }
  }
  return undefined;
}

export async function readProjectSdks(root: string): Promise<ProjectSdks> {
  const result: ProjectSdks = {
    root,
    java: { modules: {} },
    go: { modules: {} },
    python: { modules: {} },
    node: {},
    rust: {},
  };

  const [miscXml, workspaceXml, modulesXml, rootFiles, ideaFiles, goMod, rustToml, rustPlain] =
    await Promise.all([
      fs.readFile(path.join(root, ".idea", "misc.xml"), "utf8").catch(() => undefined),
      fs.readFile(path.join(root, ".idea", "workspace.xml"), "utf8").catch(() => undefined),
      fs.readFile(path.join(root, ".idea", "modules.xml"), "utf8").catch(() => undefined),
      fs.readdir(root).catch(() => [] as string[]),
      fs.readdir(path.join(root, ".idea")).catch(() => [] as string[]),
      fs.readFile(path.join(root, "go.mod"), "utf8").catch(() => undefined),
      fs.readFile(path.join(root, "rust-toolchain.toml"), "utf8").catch(() => undefined),
      fs.readFile(path.join(root, "rust-toolchain"), "utf8").catch(() => undefined),
    ]);

  // 1. .idea/misc.xml
  if (miscXml) {
    try {
      const doc = parser.parse(miscXml);
      for (const component of list(doc.project?.component)) {
        const name = component["@_name"];
        if (name === "ProjectRootManager") {
          const jdkType = component["@_project-jdk-type"] || "";
          const jdkName = component["@_project-jdk-name"] || undefined;
          if (!jdkType || jdkType === "JavaSDK") {
            result.java.name = jdkName;
            result.java.languageLevel = component["@_languageLevel"];
          } else if (jdkType === "Go SDK") {
            result.go.sdkName = jdkName;
          } else if (jdkType === "Python SDK") {
            result.python.sdkName = jdkName;
          }
        } else if (name === "RustProjectSettings") {
          const tc = list(component.option).find((o) => o["@_name"] === "toolchainHomeDirectory")?.["@_value"];
          if (typeof tc === "string" && tc.trim()) {
            result.rust.toolchainHome = expandIdeaMacros(root, tc.trim());
          }
        }
      }
    } catch { /* ignore malformed misc.xml */ }
  }

  // 2. .idea/workspace.xml (GoLand GOROOT, WebStorm Node interpreter, RustProjectSettings)
  if (workspaceXml) {
    try {
      const doc = parser.parse(workspaceXml);
      for (const component of list(doc.project?.component)) {
        const name = component["@_name"];
        if (name === "GOROOT") {
          const raw =
            component["@_url"] ||
            component["@_path"] ||
            list(component.option).find((o) => ["url", "path"].includes(o["@_name"]))?.["@_value"];
          if (typeof raw === "string" && raw.trim()) {
            result.go.goroot = expandIdeaMacros(root, raw.trim());
          }
        } else if (name === "PropertiesComponent" && !result.node.interpreter) {
          result.node.interpreter = readNodeInterpreterFromProperties(component, root);
        } else if (name === "RustProjectSettings" && !result.rust.toolchainHome) {
          const tc = list(component.option).find((o) => o["@_name"] === "toolchainHomeDirectory")?.["@_value"];
          if (typeof tc === "string" && tc.trim()) {
            result.rust.toolchainHome = expandIdeaMacros(root, tc.trim());
          }
        }
      }
    } catch { /* ignore malformed workspace.xml */ }
  }

  // 3. .idea/modules.xml & *.iml
  const moduleFiles = new Set<string>();
  if (modulesXml) {
    try {
      const doc = parser.parse(modulesXml);
      for (const component of list(doc.project?.component)) {
        for (const mod of list(component.modules?.module)) {
          const file = mod["@_filepath"] || mod["@_fileurl"];
          if (file) moduleFiles.add(expandIdeaMacros(root, file));
        }
      }
    } catch { /* ignore malformed modules.xml */ }
  }
  for (const name of rootFiles) if (name.endsWith(".iml")) moduleFiles.add(path.join(root, name));
  for (const name of ideaFiles) if (name.endsWith(".iml")) moduleFiles.add(path.join(root, ".idea", name));

  await Promise.all(
    Array.from(moduleFiles)
      .filter((file) => isPathWithin(file, root))
      .map(async (file) => {
        try {
          const doc = parser.parse(await fs.readFile(file, "utf8"));
          const manager = list(doc.module?.component).find(
            (component) => component["@_name"] === "NewModuleRootManager",
          );
          const modName = path.basename(file, ".iml");
          for (const entry of list(manager?.orderEntry)) {
            if (entry?.["@_type"] !== "jdk" || !entry["@_jdkName"]) continue;
            const jdkType = entry["@_jdkType"] || "";
            if (!jdkType || jdkType === "JavaSDK") result.java.modules[modName] = entry["@_jdkName"];
            else if (jdkType === "Go SDK") result.go.modules[modName] = entry["@_jdkName"];
            else if (jdkType === "Python SDK") result.python.modules[modName] = entry["@_jdkName"];
          }
        } catch { /* ignore unrelated or malformed .iml */ }
      }),
  );

  // 4. go.mod declared version (informational hint)
  if (goMod) {
    const tcMatch = /^\s*toolchain\s+(go[\d.\w-]+)/m.exec(goMod);
    const goMatch = /^\s*go\s+([\d.]+)/m.exec(goMod);
    result.go.goModVersion = tcMatch?.[1] || (goMatch ? `go ${goMatch[1]}` : undefined);
  }

  // 5. rust-toolchain.toml / rust-toolchain (informational & default channel fallback)
  if (rustToml) {
    const channel = /^\s*channel\s*=\s*["']([^"']+)["']/m.exec(rustToml)?.[1];
    if (channel) result.rust.channel = channel;
  } else if (rustPlain) {
    const line = rustPlain.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith("#"));
    if (line) result.rust.channel = line;
  }

  return result;
}

async function resolveRustupChannel(channel: string, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): Promise<string | undefined> {
  const normalized = channel.trim().toLowerCase();
  if (!normalized || normalized === "default") return undefined;
  const toolchainsDir = path.join(env.RUSTUP_HOME ?? path.join(home, ".rustup"), "toolchains");
  const entries = await fs.readdir(toolchainsDir).catch(() => [] as string[]);
  const matched =
    entries.find((name) => name.toLowerCase() === normalized) ||
    entries.find((name) => name.toLowerCase().startsWith(`${normalized}-`));
  if (!matched) return undefined;
  try {
    return await resolveToolchain("rust", path.join(toolchainsDir, matched));
  } catch {
    return undefined;
  }
}

export async function resolveRuntimeToolchain(
  c: RunConfig,
  options: { home?: string; env?: NodeJS.ProcessEnv; configRoots?: string[] } = {},
): Promise<RunConfig> {
  if (c.kind === "java") {
    return resolveJavaRuntime(c);
  }

  // Explicit user-selected toolchainPath always takes precedence and fails fast if invalid.
  if (c.toolchainPath) {
    const kind =
      c.kind === "typescript" || c.kind === "npm"
        ? "node"
        : c.kind === "go" || c.kind === "rust" || c.kind === "python" || c.kind === "node"
          ? c.kind
          : undefined;
    if (!kind) throw new Error("此配置类型不支持选择工具链");
    return { ...c, toolchainPath: await resolveToolchain(kind, c.toolchainPath) };
  }

  // Otherwise try inheriting from native .idea project settings or imported IDEA fields safely.
  const hasIdea = existsSync(path.join(c.root, ".idea"));
  const hasRustToolchain =
    c.kind === "rust" &&
    (!!c.rustChannel ||
      !!cargoRunCommand(c).toolchain ||
      existsSync(path.join(c.root, "rust-toolchain.toml")) ||
      existsSync(path.join(c.root, "rust-toolchain")));
  if (!hasIdea && !hasRustToolchain && !(c.interpreter && c.interpreter !== "project")) {
    return c;
  }
  const project = hasIdea || hasRustToolchain ? await readProjectSdks(c.root) : undefined;

  if (c.kind === "go") {
    if (project?.go.goroot) {
      try {
        return { ...c, toolchainPath: await resolveToolchain("go", project.go.goroot) };
      } catch { /* fallback if .idea GOROOT came from another machine */ }
    }
    const sdkName = (c.module && project?.go.modules[c.module]) || project?.go.sdkName;
    if (sdkName) {
      const { sdks } = await readAllIdeaRegisteredSdks(options);
      const matched = sdks.find((s) => s.kind === "go" && s.name === sdkName);
      if (matched) {
        try {
          return { ...c, toolchainPath: await resolveToolchain("go", matched.home) };
        } catch { /* fallback to path-like sdkName or default go */ }
      }
      try {
        return { ...c, toolchainPath: await resolveToolchain("go", expandIdeaMacros(c.root, sdkName)) };
      } catch { /* fallback to default go */ }
    }
    return c;
  }

  if (c.kind === "python") {
    if (c.interpreter && c.interpreter !== "project") {
      try {
        return {
          ...c,
          toolchainPath: await resolveToolchain("python", expandIdeaMacros(c.root, c.interpreter)),
        };
      } catch { /* keep raw interpreter if relative/command name */ }
    }
    const sdkName = (c.module && project?.python.modules[c.module]) || project?.python.sdkName;
    if (sdkName) {
      const { sdks } = await readAllIdeaRegisteredSdks(options);
      const matched = sdks.find((s) => s.kind === "python" && s.name === sdkName);
      if (matched) {
        try {
          return { ...c, toolchainPath: await resolveToolchain("python", matched.home) };
        } catch { /* fallback to path-like sdkName or default python */ }
      }
      try {
        return { ...c, toolchainPath: await resolveToolchain("python", expandIdeaMacros(c.root, sdkName)) };
      } catch { /* fallback to default python */ }
    }
    return c;
  }

  if (c.kind === "node" || c.kind === "typescript" || c.kind === "npm") {
    const rawInterpreter =
      c.kind !== "typescript" && c.interpreter && c.interpreter !== "project"
        ? expandIdeaMacros(c.root, c.interpreter)
        : project?.node.interpreter;
    if (rawInterpreter && path.isAbsolute(rawInterpreter)) {
      try {
        return { ...c, toolchainPath: await resolveToolchain("node", rawInterpreter) };
      } catch { /* fallback to default node */ }
    }
    return c;
  }

  if (c.kind === "rust") {
    const commandChannel = cargoRunCommand(c).toolchain;
    const channel = commandChannel || c.rustChannel || project?.rust.channel;
    if (channel) {
      const resolved = await resolveRustupChannel(channel, options.env, options.home);
      if (resolved) return { ...c, toolchainPath: resolved };
    }
    // Keep an unresolved command override for the rustup proxy to handle.
    if (commandChannel) return c;
    if (project?.rust.toolchainHome) {
      try {
        return { ...c, toolchainPath: await resolveToolchain("rust", project.rust.toolchainHome) };
      } catch { /* fallback to default cargo */ }
    }
    return c;
  }

  return c;
}
