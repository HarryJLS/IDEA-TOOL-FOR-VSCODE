import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { XMLParser } from "fast-xml-parser";
import { expandIdeaMacros, isPathWithin, RunConfig } from "./model";
import { probeToolchain, resolveToolchain, Toolchain } from "./toolchains";

const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_", parseAttributeValue: false, parseTagValue: false });
const list = (value: any): any[] => value == null ? [] : Array.isArray(value) ? value : [value];
let ideaJavaSdkCache: { ts: number; data: IdeaJavaSdk[] } | undefined;
const JAVA_SDK_CACHE_TTL_MS = 15_000;

export interface IdeaJavaSdk {
  name: string;
  home: string;
  version: string;
  source: string;
}

export function javaSdkReference(value: string): string {
  return /^java(?:\.exe)?$/i.test(path.basename(value)) && path.basename(path.dirname(value)) === "bin"
    ? path.dirname(path.dirname(value)) : value;
}

export function readJavaSdkTable(xml: string, home = os.homedir(), source = "IDEA"): IdeaJavaSdk[] {
  const doc = parser.parse(xml);
  return list(doc.application?.component).filter(component => component["@_name"] === "ProjectJdkTable")
    .flatMap(component => list(component.jdk)).filter(sdk => sdk.type?.["@_value"] === "JavaSDK")
    .map(sdk => ({
      name: sdk.name?.["@_value"] || "",
      home: String(sdk.homePath?.["@_value"] || "").replace(/\$USER_HOME\$/g, home),
      version: sdk.version?.["@_value"] || "",
      source,
    })).filter(sdk => sdk.name && path.isAbsolute(sdk.home));
}

export async function readIdeaJavaSdks(options: { home?: string; configRoots?: string[] } = {}): Promise<IdeaJavaSdk[]> {
  const useCache = !options.home && !options.configRoots;
  if (useCache && ideaJavaSdkCache && Date.now() - ideaJavaSdkCache.ts < JAVA_SDK_CACHE_TTL_MS) {
    return ideaJavaSdkCache.data;
  }
  const home = options.home ?? os.homedir();
  const roots = options.configRoots ?? [
    path.join(home, "Library", "Application Support", "JetBrains"),
    path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "JetBrains"),
    path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "JetBrains"),
  ];
  const files: string[] = [];
  for (const root of new Set(roots)) {
    const entries = await fs.readdir(root).catch(() => [] as string[]);
    // Prefer newer IDEA registries when the same SDK name exists in several IDE versions.
    for (const entry of entries.filter(name => /^(IntelliJIdea|IdeaIC|GoLand|RustRover|PyCharm)/.test(name))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true })))
      files.push(path.join(root, entry, "options", "jdk.table.xml"));
  }
  const xmls = await Promise.all(files.map(file => fs.readFile(file, "utf8").catch(() => undefined)));
  const result: IdeaJavaSdk[] = [];
  const seenNames = new Set<string>();
  for (let i = 0; i < files.length; i++) {
    const xml = xmls[i];
    if (!xml) continue;
    try {
      for (const sdk of readJavaSdkTable(xml, home, files[i])) {
        if (!seenNames.has(sdk.name)) {
          seenNames.add(sdk.name);
          result.push(sdk);
        }
      }
    } catch { /* An unavailable IDE registry does not prevent system discovery. */ }
  }
  if (useCache) ideaJavaSdkCache = { ts: Date.now(), data: result };
  return result;
}

export interface ProjectJavaSdk {
  root: string;
  name?: string;
  languageLevel?: string;
  modules: Record<string, string>;
}

export async function readProjectJavaSdk(root: string): Promise<ProjectJavaSdk> {
  const result: ProjectJavaSdk = { root, modules: {} };
  try {
    const doc = parser.parse(await fs.readFile(path.join(root, ".idea", "misc.xml"), "utf8"));
    const manager = list(doc.project?.component).find(component => component["@_name"] === "ProjectRootManager");
    if (manager?.["@_project-jdk-type"] === "JavaSDK" || !manager?.["@_project-jdk-type"])
      result.name = manager?.["@_project-jdk-name"] || undefined;
    result.languageLevel = manager?.["@_languageLevel"];
  } catch { /* VS Code projects may have no IDEA project SDK. */ }
  const moduleFiles = new Set<string>();
  try {
    const doc = parser.parse(await fs.readFile(path.join(root, ".idea", "modules.xml"), "utf8"));
    for (const component of list(doc.project?.component)) {
      for (const module of list(component.modules?.module)) {
        const file = module["@_filepath"] || module["@_fileurl"];
        if (file) moduleFiles.add(expandIdeaMacros(root, file));
      }
    }
  } catch { /* Try module files directly under the project as well. */ }
  for (const directory of [root, path.join(root, ".idea")]) {
    for (const name of await fs.readdir(directory).catch(() => [] as string[]))
      if (name.endsWith(".iml")) moduleFiles.add(path.join(directory, name));
  }
  for (const file of moduleFiles) {
    if (!isPathWithin(file, root)) continue;
    try {
      const doc = parser.parse(await fs.readFile(file, "utf8"));
      const manager = list(doc.module?.component).find(component => component["@_name"] === "NewModuleRootManager");
      const explicit = list(manager?.orderEntry).find(entry => entry["@_type"] === "jdk" && (!entry["@_jdkType"] || entry["@_jdkType"] === "JavaSDK"));
      if (explicit?.["@_jdkName"]) result.modules[path.basename(file, ".iml")] = explicit["@_jdkName"];
    } catch { /* Keep unrelated or malformed module files untouched. */ }
  }
  return result;
}

export async function resolveJavaRuntime(c: RunConfig, registered?: IdeaJavaSdk[]): Promise<RunConfig> {
  const project = await readProjectJavaSdk(c.root);
  const reference = c.javaSdk || c.toolchainPath || (c.module && project.modules[c.module]) || project.name;
  if (!reference) return c;
  const expanded = expandIdeaMacros(c.root, reference);
  if (path.isAbsolute(expanded)) return { ...c, toolchainPath: await resolveToolchain("java", expanded) };
  const sdk = (registered ?? await readIdeaJavaSdks()).find(sdk => sdk.name === reference);
  if (!sdk) throw new Error("找不到 IDEA SDK “" + reference + "”。请在运行 JDK 中选择已安装的 SDK 或自定义 JDK 路径。");
  return { ...c, toolchainPath: await resolveToolchain("java", sdk.home) };
}

export async function discoverIdeaJavaToolchains(registered?: IdeaJavaSdk[]): Promise<Toolchain[]> {
  const listSdks = registered ?? (await readIdeaJavaSdks());
  return Promise.all(listSdks.map(async sdk => {
    const item: Toolchain = { kind: "java", path: sdk.home, javaHome: sdk.home, sdkName: sdk.name, version: sdk.version, sources: ["IDEA SDK"] };
    try {
      item.path = await resolveToolchain("java", sdk.home);
      item.version = await probeToolchain("java", item.path);
    } catch (error) { item.error = (error as Error).message; }
    return item;
  }));
}
