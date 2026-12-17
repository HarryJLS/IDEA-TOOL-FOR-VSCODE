import { XMLParser, XMLBuilder, XMLValidator } from "fast-xml-parser";
import {
  expandIdeaMacros,
  makeConfig,
  PackageManager,
  RunConfig,
  VALID_KINDS,
} from "./model";
import path from "node:path";
import { javaSdkReference } from "./javaSdk";

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseAttributeValue: false,
  parseTagValue: false,
  processEntities: true,
  cdataPropName: "__cdata",
  commentPropName: "__comment",
  ignoreDeclaration: false,
});

const builder = new XMLBuilder({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  format: true,
  suppressEmptyNode: true,
  suppressBooleanAttributes: false,
  cdataPropName: "__cdata",
  commentPropName: "__comment",
  processEntities: true,
});

const list = (v: any): any[] => (v == null ? [] : Array.isArray(v) ? v : [v]);

function detectPackageManagerFromValue(val?: string): PackageManager | undefined {
  if (!val) return undefined;
  const lower = val.toLowerCase();
  if (lower.includes("pnpm")) return "pnpm";
  if (lower.includes("yarn")) return "yarn";
  if (lower.includes("bun")) return "bun";
  if (lower.includes("npm")) return "npm";
  return undefined;
}

function getRunConfigNodes(doc: any): any[] {
  const components = list(doc.project?.component ?? doc.component);
  return components
    .filter((x) =>
      ["RunManager", "ProjectRunConfigurationManager"].includes(x["@_name"]),
    )
    .flatMap((x) => list(x.configuration))
    .filter((n) => n["@_default"] !== "true");
}

function parseConfigNode(node: any, root: string, source: string): RunConfig {
  const opts: Record<string, string> = Object.fromEntries(
    list(node.option).map((o) => [o["@_name"], String(o["@_value"] ?? "")]),
  );
  const type = node["@_type"] || "";
  let kind: RunConfig["kind"] = "unsupported";
  let entry = "";
  let extra: Partial<RunConfig> = {};

  if (
    [
      "Application",
      "SpringBootApplication",
      "SpringBootApplicationConfigurationType",
    ].includes(type)
  ) {
    kind = "java";
    if (opts.ALTERNATIVE_JRE_PATH_ENABLED === "true")
      extra.javaSdk = opts.ALTERNATIVE_JRE_PATH || undefined;
    extra.mainClass = opts.MAIN_CLASS_NAME || opts.SPRING_BOOT_MAIN_CLASS;
    extra.module = node.module?.["@_name"];
    if (opts.ACTIVE_PROFILES) extra.activeProfiles = opts.ACTIVE_PROFILES;
    if (type.includes("SpringBoot")) extra.framework = "spring-boot";
  } else if (type === "JarApplication") {
    kind = "java";
    if (opts.ALTERNATIVE_JRE_PATH_ENABLED === "true")
      extra.javaSdk = opts.ALTERNATIVE_JRE_PATH || undefined;
    entry = opts.JAR_PATH || "";
  } else if (/Python\.DjangoServer/.test(type)) {
    kind = "python";
    entry = opts.SCRIPT_NAME || "manage.py";
    extra.framework = "django";
    extra.module = node.module?.["@_name"];
    const sdkHome =
      opts.IS_MODULE_SDK !== "true" && opts.SDK_HOME
        ? expandIdeaMacros(root, opts.SDK_HOME)
        : "";
    if (sdkHome) {
      extra.interpreter = sdkHome;
      if (path.isAbsolute(sdkHome)) extra.toolchainPath = sdkHome;
    }
    const host = opts.host || "";
    const port = opts.port || "";
    const addr = host && port ? `${host}:${port}` : port || "";
    const extraOpts = opts.additionalOptions || "";
    extra.args = ["runserver", addr, extraOpts].filter(Boolean).join(" ");
  } else if (/PythonConfigurationType/.test(type)) {
    kind = "python";
    entry = opts.SCRIPT_NAME || "";
    extra.module = node.module?.["@_name"];
    if (opts.MODULE_MODE === "true") {
      extra.pythonModule = entry;
      entry = "";
    }
    const sdkHome =
      opts.IS_MODULE_SDK !== "true" && opts.SDK_HOME
        ? expandIdeaMacros(root, opts.SDK_HOME)
        : "";
    if (sdkHome) {
      extra.interpreter = sdkHome;
      if (path.isAbsolute(sdkHome)) extra.toolchainPath = sdkHome;
    }
  } else if (/NodeJSConfigurationType/.test(type)) {
    entry =
      node["@_path-to-js-file"] || opts.pathToJsFile || opts.JS_FILE || "";
    kind = /\.[cm]?ts$/i.test(entry) ? "typescript" : "node";
    const rawNode =
      node["@_path-to-node"] ??
      node["@_node-interpreter"] ??
      opts.nodeInterpreter ??
      "";
    if (rawNode && rawNode !== "project") {
      const expanded = expandIdeaMacros(root, rawNode);
      if (
        path.isAbsolute(expanded) &&
        (kind === "node" || /^node(?:\.exe)?$/i.test(path.basename(expanded)))
      ) {
        extra.toolchainPath = expanded;
      } else {
        extra.interpreter = expanded;
      }
    }
  } else if (/js\.build_tools\.npm/.test(type)) {
    kind = "npm";
    entry =
      list(node.scripts?.script)[0]?.["@_value"] ||
      opts.SCRIPT_NAME ||
      "start";
    const pkgJson =
      node["package-json"]?.["@_value"] || opts.packageJsonPath || "";
    extra.cwd = pkgJson ? path.dirname(pkgJson) : ".";
    const rawNode =
      node["node-interpreter"]?.["@_value"] ?? opts.nodeInterpreter ?? "";
    if (rawNode && rawNode !== "project") {
      const expanded = expandIdeaMacros(root, rawNode);
      if (path.isAbsolute(expanded)) extra.toolchainPath = expanded;
    }
    const pm = detectPackageManagerFromValue(
      node["package-manager"]?.["@_value"] ||
        node["@_package-manager"] ||
        opts.packageManager,
    );
    if (pm) extra.packageManager = pm;
  } else if (/CargoCommandRunConfiguration/.test(type)) {
    kind = "rust";
    const command = opts.command || "run";
    extra.package = /(?:--package|-p)\s+(\S+)/.exec(command)?.[1];
    extra.bin = /--bin\s+(\S+)/.exec(command)?.[1];
    extra.command = command;
    if (opts.channel && opts.channel.toUpperCase() !== "DEFAULT") {
      extra.rustChannel = opts.channel;
    }
  } else if (/GoApplicationRunConfiguration/.test(type)) {
    kind = "go";
    extra.module = node.module?.["@_name"];
    const goKindRaw = (
      node.kind?.["@_value"] ||
      opts.kind ||
      ""
    ).toUpperCase();
    if (
      goKindRaw === "FILE" ||
      goKindRaw === "DIRECTORY" ||
      goKindRaw === "PACKAGE"
    ) {
      extra.goKind = goKindRaw;
    }
    if (extra.goKind === "PACKAGE") {
      entry =
        node.package?.["@_value"] ||
        opts.package ||
        node.directory?.["@_value"] ||
        opts.directory ||
        ".";
    } else if (extra.goKind === "FILE") {
      entry =
        node.filePath?.["@_value"] ||
        opts.filePath ||
        node.directory?.["@_value"] ||
        opts.directory ||
        ".";
    } else {
      entry =
        node.directory?.["@_value"] ||
        opts.directory ||
        node.filePath?.["@_value"] ||
        opts.filePath ||
        node.package?.["@_value"] ||
        opts.package ||
        ".";
    }
  } else if (/ShConfigurationType/.test(type)) {
    kind = "shell";
    entry = opts.SCRIPT_PATH || "";
    if (opts.SCRIPT_TEXT && !entry) extra.command = opts.SCRIPT_TEXT;
  } else if (type === "VscodeStartTool") {
    try {
      const own = JSON.parse(opts.STARTTOOL_CONFIG);
      const validKind = VALID_KINDS.includes(own.kind) ? own.kind : "unsupported";
      return makeConfig(root, validKind, String(own.entry || ""), node["@_name"], {
        ...own,
        kind: validKind,
        root,
        source,
        ideaType: type,
      });
    } catch {
      /* Keep invalid/custom configurations visible, never execute them implicitly. */
    }
  }

  const relative = (p: string) => expandIdeaMacros(root, p);
  if (entry && kind !== "npm" && extra.goKind !== "PACKAGE") {
    entry = relative(entry);
  }

  const env = Object.fromEntries(
    list(node.envs?.env)
      .filter((e) => e?.["@_name"])
      .map((e) => [e["@_name"], String(e["@_value"] ?? "")]),
  );

  const allowParallel =
    node["@_allowRunningInParallel"] === "true" ||
    opts.ALLOW_PARALLEL_RUN === "true";

  const goParams =
    node.go_parameters?.["@_value"] || opts.go_parameters || "";

  return makeConfig(root, kind, entry, node["@_name"] || "未命名配置", {
    ...extra,
    cwd: relative(
      node["@_working-dir"] ||
        node.working_directory?.["@_value"] ||
        opts.SCRIPT_WORKING_DIRECTORY ||
        opts.WORKING_DIRECTORY ||
        opts.workingDirectory ||
        extra.cwd ||
        ".",
    ),
    args:
      extra.args ??
      (node["@_application-parameters"] ||
        node.arguments?.["@_value"] ||
        node.parameters?.["@_value"] ||
        opts.PROGRAM_PARAMETERS ||
        opts.PARAMETERS ||
        opts.SCRIPT_OPTIONS ||
        opts.arguments ||
        ""),
    vmArgs:
      node["@_node-parameters"] || opts.VM_PARAMETERS || goParams || "",
    env,
    ...(allowParallel ? { allowParallel: true } : {}),
    source,
    ideaType: type,
    unsupportedReason:
      kind === "unsupported"
        ? `暂不支持 IDEA 配置类型 ${type}，请使用自定义命令或调试配置。`
        : undefined,
  });
}

function mergeOwnFieldsFromNode(node: any, c: RunConfig): RunConfig {
  const nativeOptions = list(node?.option);
  const raw = nativeOptions.find(
    (o) => o["@_name"] === "STARTTOOL_CONFIG",
  )?.["@_value"];
  if (!raw || c.ideaType === "VscodeStartTool") return c;
  try {
    const own = JSON.parse(raw);
    const hasOption = (...names: string[]) =>
      nativeOptions.some((o) => names.includes(o["@_name"]));
    // An explicit native default is authoritative too; it must not revive old plugin paths.
    const nativeRuntime =
      c.kind === "python"
        ? hasOption("IS_MODULE_SDK", "SDK_HOME", "SDK_NAME", "INTERPRETER")
        : c.kind === "node" || c.kind === "typescript"
          ? node?.["@_path-to-node"] !== undefined ||
            node?.["@_node-interpreter"] !== undefined ||
            hasOption("nodeInterpreter")
          : c.kind === "npm"
            ? node?.["node-interpreter"] !== undefined ||
              hasOption("nodeInterpreter")
            : false;
    return {
      ...c,
      kind: own.kind === "typescript" ? "typescript" : c.kind,
      configKey:
        typeof own.configKey === "string" ? own.configKey : c.configKey,
      debug: own.debug,
      framework: own.framework || c.framework,
      packageManager: own.packageManager || c.packageManager,
      envFiles: Array.isArray(own.envFiles) ? own.envFiles : c.envFiles,
      allowParallel:
        typeof own.allowParallel === "boolean"
          ? own.allowParallel
          : c.allowParallel,
      activeProfiles: own.activeProfiles || c.activeProfiles,
      goKind: own.goKind || c.goKind,
      rustChannel: hasOption("channel")
        ? c.rustChannel
        : c.rustChannel || own.rustChannel,
      interpreter: nativeRuntime
        ? c.interpreter
        : (c.interpreter ?? own.interpreter),
      javaSdk:
        c.kind === "java"
          ? hasOption("ALTERNATIVE_JRE_PATH_ENABLED")
            ? c.javaSdk
            : own.javaSdk ||
              (own.toolchainPath
                ? javaSdkReference(own.toolchainPath)
                : undefined)
          : undefined,
      toolchainPath:
        c.kind === "java"
          ? undefined
          : nativeRuntime
            ? c.toolchainPath
            : c.toolchainPath
              ? c.toolchainPath
              : Object.prototype.hasOwnProperty.call(own, "toolchainPath")
                ? typeof own.toolchainPath === "string" && own.toolchainPath
                  ? own.toolchainPath
                  : undefined
                : undefined,
      entry: own.entry || c.entry,
    };
  } catch {
    return c;
  }
}

const LARGE_WORKSPACE_XML_BYTES = 64 * 1024;

/**
 * Extract the `<component name="RunManager">...</component>` slice from large
 * `.idea/workspace.xml` files (often 1–10 MB) so reads/writes skip parsing and
 * re-serializing unrelated JetBrains components.
 */
function findRunManagerComponentSpan(xml: string): { start: number; end: number; slice: string } | undefined {
  if (xml.length < LARGE_WORKSPACE_XML_BYTES) return undefined;
  const openRe = /<component\b[^>]*\bname=(["'])RunManager\1[^>]*>/g;
  const match = openRe.exec(xml);
  if (!match) return undefined;
  const start = match.index;
  const openTag = match[0];
  if (openTag.endsWith("/>")) {
    return { start, end: start + openTag.length, slice: openTag };
  }
  // Track nested <component> tags (rare, but safe) to locate the matching </component>.
  const tagRe = /<\/?component\b[^>]*>/g;
  tagRe.lastIndex = start + openTag.length;
  let depth = 1;
  let next: RegExpExecArray | null;
  while ((next = tagRe.exec(xml)) !== null) {
    const tag = next[0];
    if (tag.startsWith("</")) {
      depth--;
      if (depth === 0) {
        const end = next.index + tag.length;
        return { start, end, slice: xml.slice(start, end) };
      }
    } else if (!tag.endsWith("/>")) {
      depth++;
    }
  }
  return undefined;
}

export function readIdeaSelectedName(xml: string): string | undefined {
  try {
    const span = findRunManagerComponentSpan(xml);
    const target = span ? span.slice : xml;
    if (XMLValidator.validate(target) !== true) return undefined;
    const doc = parser.parse(target);
    return extractSelectedNameFromDoc(doc);
  } catch {
    return undefined;
  }
}

function extractSelectedNameFromDoc(doc: any): string | undefined {
  const components = list(doc.project?.component ?? doc.component);
  const rm = components.find((x) => x["@_name"] === "RunManager");
  const raw = rm?.["@_selected"];
  if (typeof raw !== "string" || !raw) return undefined;
  // IDEA formats selected as "<TypeLabel>.<ConfigName>", e.g. "Application.Main" or "Spring Boot.Web"
  const dot = raw.indexOf(".");
  return dot >= 0 ? raw.slice(dot + 1) : raw;
}

/** Single-pass XML parse returning configs with plugin fields merged and optional IDEA selected name. */
export function readIdeaFile(
  xml: string,
  root: string,
  source: string,
): { configs: RunConfig[]; selectedName?: string } {
  const span = findRunManagerComponentSpan(xml);
  const target = span ? span.slice : xml;
  const valid = XMLValidator.validate(target);
  if (valid !== true) throw new Error(valid.err.msg);
  const doc = parser.parse(target);
  const nodes = getRunConfigNodes(doc);
  const configs = nodes.map((node) =>
    mergeOwnFieldsFromNode(node, parseConfigNode(node, root, source)),
  );
  return { configs, selectedName: extractSelectedNameFromDoc(doc) };
}

export function readIdea(
  xml: string,
  root: string,
  source: string,
): RunConfig[] {
  const span = findRunManagerComponentSpan(xml);
  const target = span ? span.slice : xml;
  const valid = XMLValidator.validate(target);
  if (valid !== true) throw new Error(valid.err.msg);
  const doc = parser.parse(target);
  return getRunConfigNodes(doc).map((node) =>
    parseConfigNode(node, root, source),
  );
}

/** Build minimal plugin-only metadata so native JetBrains XML stays clean and conflict-free. */
function buildPluginMetadata(
  c: RunConfig,
  type: string,
): Record<string, unknown> | undefined {
  if (type === "VscodeStartTool") {
    const { root, source, id, ...saved } = c;
    return { ...saved, toolchainPath: c.toolchainPath || null };
  }
  const meta: Record<string, unknown> = {};
  if (c.kind === "typescript") meta.kind = "typescript";
  if (c.configKey) meta.configKey = c.configKey;
  if (c.debug && Object.keys(c.debug).length > 0) meta.debug = c.debug;
  if (c.framework && !(c.kind === "java" && c.framework === "spring-boot" && type.includes("SpringBoot"))) {
    meta.framework = c.framework;
  }
  if (c.kind !== "npm" && c.packageManager) meta.packageManager = c.packageManager;
  if (c.envFiles && c.envFiles.length > 0) meta.envFiles = c.envFiles;
  if (c.kind === "typescript" && c.interpreter) meta.interpreter = c.interpreter;
  if ((c.kind === "go" || c.kind === "rust") && c.toolchainPath) {
    meta.toolchainPath = c.toolchainPath;
  }
  if ((c.kind === "java" && type !== "JarApplication" && c.entry) || (c.kind === "rust" && c.entry)) {
    meta.entry = c.entry;
  }
  return Object.keys(meta).length > 0 ? meta : undefined;
}

export function writeIdea(
  c: RunConfig,
  previous?: string,
  originalName?: string,
): string {
  const span = previous ? findRunManagerComponentSpan(previous) : undefined;
  let doc: any = previous
    ? parser.parse(span ? span.slice : previous)
    : { component: { "@_name": "ProjectRunConfigurationManager" } };
  const components = list(doc.project?.component ?? doc.component);
  let component =
    components.find((x) =>
      list(x.configuration).some(
        (n) => n["@_name"] === (originalName || c.name),
      ),
    ) ||
    components.find((x) =>
      ["RunManager", "ProjectRunConfigurationManager"].includes(x["@_name"]),
    );
  if (!component) throw new Error("无法识别 IDEA 配置文件");
  const nodes = list(component.configuration);
  // A single shared file can contain several configurations; preserve its other nodes.
  let node = nodes.find((n) => n["@_name"] === (originalName || c.name));
  if (!node && nodes.length === 1 && !doc.project) node = nodes[0];
  if (!node) {
    node = {};
    nodes.push(node);
  }
  node["@_name"] = c.name;
  const type =
    c.ideaType ||
    (c.kind === "java"
      ? c.framework === "spring-boot"
        ? "SpringBootApplicationConfigurationType"
        : "Application"
      : c.kind === "python"
        ? "PythonConfigurationType"
        : c.kind === "rust"
          ? "CargoCommandRunConfiguration"
          : c.kind === "node" || c.kind === "typescript"
            ? "NodeJSConfigurationType"
            : c.kind === "npm"
              ? "js.build_tools.npm"
              : c.kind === "go"
                ? "GoApplicationRunConfiguration"
                : c.kind === "shell"
                  ? "ShConfigurationType"
                  : "VscodeStartTool");
  node["@_type"] = type;
  node["@_factoryName"] =
    (
      {
        Application: "Application",
        SpringBootApplication: "Spring Boot",
        SpringBootApplicationConfigurationType: "Spring Boot",
        JarApplication: "JAR Application",
        PythonConfigurationType: "Python",
        "Python.DjangoServer": "Django Server",
        CargoCommandRunConfiguration: "Cargo Command",
        NodeJSConfigurationType: "Node.js",
        "js.build_tools.npm": "npm",
        GoApplicationRunConfiguration: "Go Application",
        ShConfigurationType: "Shell Script",
      } as Record<string, string>
    )[type] ||
    node["@_factoryName"] ||
    type;

  if (c.allowParallel) node["@_allowRunningInParallel"] = "true";
  else delete node["@_allowRunningInParallel"];

  const opts = list(node.option);
  const hasOpt = (name: string) => opts.some((x) => x["@_name"] === name);
  const set = (name: string, value: string) => {
    let o = opts.find((x) => x["@_name"] === name);
    if (!o) {
      o = { "@_name": name };
      opts.push(o);
    }
    o["@_value"] = value;
  };
  const delOpt = (name: string) => {
    const idx = opts.findIndex((x) => x["@_name"] === name);
    if (idx >= 0) opts.splice(idx, 1);
  };
  // Always use JetBrains-standard forward slashes inside $PROJECT_DIR$ paths for cross-OS compatibility.
  const ideaPath = (p: string) => {
    const resolvedRoot = path.resolve(c.root);
    const resolved = path.resolve(resolvedRoot, p);
    const rootCmp =
      process.platform === "win32" ? resolvedRoot.toLowerCase() : resolvedRoot;
    const resCmp =
      process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (resCmp === rootCmp) return "$PROJECT_DIR$";
    if (resCmp.startsWith(rootCmp + path.sep)) {
      const rel = resolved.slice(resolvedRoot.length).replaceAll("\\", "/");
      return "$PROJECT_DIR$" + rel;
    }
    return resolved.replaceAll("\\", "/");
  };

  if (c.kind === "java") {
    set("WORKING_DIRECTORY", ideaPath(c.cwd || "."));
    set("PROGRAM_PARAMETERS", c.args);
    set("VM_PARAMETERS", c.vmArgs);
    const sdk =
      c.javaSdk ??
      (c.toolchainPath ? javaSdkReference(c.toolchainPath) : undefined);
    const hasNativeJre = hasOpt("ALTERNATIVE_JRE_PATH_ENABLED");
    if (sdk) {
      set("ALTERNATIVE_JRE_PATH_ENABLED", "true");
      set("ALTERNATIVE_JRE_PATH", sdk);
    } else if (hasNativeJre) {
      set("ALTERNATIVE_JRE_PATH_ENABLED", "false");
    }
    if (type === "JarApplication") {
      set("JAR_PATH", ideaPath(c.entry));
    } else {
      if (hasOpt("SPRING_BOOT_MAIN_CLASS")) {
        set("SPRING_BOOT_MAIN_CLASS", c.mainClass || "");
        if (hasOpt("MAIN_CLASS_NAME")) set("MAIN_CLASS_NAME", c.mainClass || "");
      } else {
        set("MAIN_CLASS_NAME", c.mainClass || "");
      }
      if (c.module) node.module = { "@_name": c.module };
      if (c.activeProfiles) set("ACTIVE_PROFILES", c.activeProfiles);
      else if (hasOpt("ACTIVE_PROFILES")) set("ACTIVE_PROFILES", "");
    }
  } else if (c.kind === "python") {
    set("WORKING_DIRECTORY", ideaPath(c.cwd || "."));
    set("SCRIPT_NAME", c.pythonModule || ideaPath(c.entry));
    set("MODULE_MODE", String(!!c.pythonModule));
    set("PARAMETERS", c.args);
    if (c.module) node.module = { "@_name": c.module };
    const pySdk = c.toolchainPath || c.interpreter;
    const customSdk = pySdk && pySdk !== "project";
    set("IS_MODULE_SDK", String(!customSdk));
    if (customSdk) set("SDK_HOME", ideaPath(pySdk));
    else if (hasOpt("SDK_HOME")) set("SDK_HOME", "");
    // Clear references which newer PyCharm builds resolve before SDK_HOME.
    for (const name of ["SDK_NAME", "INTERPRETER"]) {
      if (hasOpt(name)) set(name, "");
    }
  } else if (c.kind === "node" || c.kind === "typescript") {
    node["@_path-to-js-file"] = ideaPath(c.entry);
    node["@_working-dir"] = ideaPath(c.cwd || ".");
    node["@_node-parameters"] = c.vmArgs;
    node["@_application-parameters"] = c.args;
    const nodeExec = c.toolchainPath || c.interpreter;
    node["@_path-to-node"] =
      nodeExec && nodeExec !== "project" ? ideaPath(nodeExec) : "project";
    delete node["@_node-interpreter"];
    if (hasOpt("pathToJsFile")) set("pathToJsFile", ideaPath(c.entry));
    if (hasOpt("arguments")) set("arguments", c.args);
  } else if (c.kind === "rust") {
    set(
      "command",
      c.command ||
        [
          "run",
          c.package && `--package ${c.package}`,
          c.bin && `--bin ${c.bin}`,
        ]
          .filter(Boolean)
          .join(" "),
    );
    set("workingDirectory", `file://${ideaPath(c.cwd || ".")}`);
    if (c.rustChannel || hasOpt("channel")) {
      set("channel", c.rustChannel || "DEFAULT");
    }
  } else if (c.kind === "npm") {
    const pkgPath = ideaPath(path.join(c.cwd || ".", "package.json"));
    if (hasOpt("packageJsonPath")) set("packageJsonPath", pkgPath);
    node["package-json"] = { "@_value": pkgPath };
    node.command = { "@_value": "run" };
    node.arguments = { "@_value": c.args };
    node.scripts = { script: { "@_value": c.entry } };
    if (c.packageManager) {
      node["package-manager"] = { "@_value": c.packageManager };
    }
    if (c.toolchainPath) {
      node["node-interpreter"] = { "@_value": ideaPath(c.toolchainPath) };
    } else if (node["node-interpreter"]) {
      node["node-interpreter"] = { "@_value": "project" };
    }
  } else if (c.kind === "go") {
    const goKind =
      c.goKind || (c.entry.endsWith(".go") ? "FILE" : "DIRECTORY");
    node.kind = { "@_value": goKind };
    if (c.module) node.module = { "@_name": c.module };
    if (goKind === "PACKAGE") {
      node.package = { "@_value": c.entry };
      delete node.filePath;
      delete node.directory;
    } else if (goKind === "FILE") {
      node.filePath = {
        "@_value": ideaPath(
          path.isAbsolute(c.entry)
            ? c.entry
            : path.join(c.cwd, c.entry || "."),
        ),
      };
      delete node.directory;
      delete node.package;
    } else {
      node.directory = {
        "@_value": ideaPath(
          path.isAbsolute(c.entry)
            ? c.entry
            : path.join(c.cwd, c.entry || "."),
        ),
      };
      delete node.filePath;
      delete node.package;
    }
    node.working_directory = { "@_value": ideaPath(c.cwd || ".") };
    node.parameters = { "@_value": c.args };
    if (c.vmArgs) node.go_parameters = { "@_value": c.vmArgs };
    else delete node.go_parameters;
  } else if (c.kind === "shell") {
    set("SCRIPT_WORKING_DIRECTORY", ideaPath(c.cwd || "."));
    if (c.entry) {
      set("SCRIPT_PATH", ideaPath(c.entry));
      set("EXECUTE_SCRIPT_FILE", "true");
      if (hasOpt("SCRIPT_TEXT")) set("SCRIPT_TEXT", "");
    } else if (c.command) {
      set("SCRIPT_TEXT", c.command);
      set("EXECUTE_SCRIPT_FILE", "false");
      if (hasOpt("SCRIPT_PATH")) set("SCRIPT_PATH", "");
    } else {
      set("SCRIPT_PATH", "");
    }
    if (c.args || hasOpt("SCRIPT_OPTIONS")) set("SCRIPT_OPTIONS", c.args);
  } else {
    set("WORKING_DIRECTORY", ideaPath(c.cwd || "."));
    set("PROGRAM_PARAMETERS", c.args);
    set("VM_PARAMETERS", c.vmArgs);
  }

  // Only emit STARTTOOL_CONFIG when plugin-specific fields exist; keep pure JetBrains configs 100% native.
  const meta = buildPluginMetadata(c, type);
  if (meta) {
    set("STARTTOOL_CONFIG", JSON.stringify(meta));
  } else {
    delOpt("STARTTOOL_CONFIG");
  }

  if (opts.length > 0) node.option = opts;
  else delete node.option;

  const envEntries = Object.entries(c.env);
  if (envEntries.length > 0) {
    node.envs = {
      env: envEntries.map(([name, value]) => ({
        "@_name": name,
        "@_value": value,
      })),
    };
  } else if (node.envs) {
    node.envs = { env: [] };
  }

  // Keep JetBrains RunManager <list> and selected attribute consistent when renaming a config.
  if (originalName && originalName !== c.name) {
    const oldSuffix = `.${originalName}`;
    if (typeof component["@_selected"] === "string") {
      const sel = component["@_selected"];
      if (sel === originalName) component["@_selected"] = c.name;
      else if (sel.endsWith(oldSuffix)) {
        component["@_selected"] = sel.slice(0, -oldSuffix.length) + `.${c.name}`;
      }
    }
    if (component.list?.item) {
      for (const item of list(component.list.item)) {
        const val = item?.["@_itemvalue"];
        if (typeof val !== "string") continue;
        if (val === originalName) item["@_itemvalue"] = c.name;
        else if (val.endsWith(oldSuffix)) {
          item["@_itemvalue"] = val.slice(0, -oldSuffix.length) + `.${c.name}`;
        }
      }
    }
  }

  component.configuration = nodes;
  if (span && previous) {
    const built = builder.build(doc).trim();
    return previous.slice(0, span.start) + built + previous.slice(span.end);
  }
  return builder.build(doc);
}

export function removeIdeaConfig(
  xml: string,
  configName: string,
): { xml: string; remaining: number } {
  const span = findRunManagerComponentSpan(xml);
  const doc = parser.parse(span ? span.slice : xml);
  const components = list(doc.project?.component ?? doc.component);
  let remaining = 0;
  for (const comp of components) {
    if (
      !["RunManager", "ProjectRunConfigurationManager"].includes(
        comp["@_name"],
      )
    )
      continue;
    const nodes = list(comp.configuration).filter(
      (n) => n["@_name"] !== configName,
    );
    comp.configuration = nodes;
    const suffix = `.${configName}`;
    // Also clean JetBrains RunManager <list><item itemvalue="Type.ConfigName"/></list> if present.
    let keptItems: any[] | undefined;
    if (comp.list?.item) {
      keptItems = list(comp.list.item).filter((item) => {
        const val = String(item?.["@_itemvalue"] ?? "");
        return val !== configName && !val.endsWith(suffix);
      });
      comp.list.item = keptItems;
    }
    // Clear dangling selected attribute if it pointed to the deleted configuration.
    if (typeof comp["@_selected"] === "string") {
      const sel = comp["@_selected"];
      if (sel === configName || sel.endsWith(suffix)) {
        const nextSelected = keptItems?.[0]?.["@_itemvalue"];
        if (typeof nextSelected === "string" && nextSelected) {
          comp["@_selected"] = nextSelected;
        } else {
          delete comp["@_selected"];
        }
      }
    }
    remaining += nodes.filter((n) => n["@_default"] !== "true").length;
  }
  if (span) {
    const built = builder.build(doc).trim();
    return { xml: xml.slice(0, span.start) + built + xml.slice(span.end), remaining };
  }
  return { xml: builder.build(doc), remaining };
}

export function readOwnFields(xml: string, configs: RunConfig[]): RunConfig[] {
  const span = findRunManagerComponentSpan(xml);
  const doc = parser.parse(span ? span.slice : xml);
  const nodes = getRunConfigNodes(doc);
  return configs.map((c, index) => {
    const node =
      nodes[index]?.["@_name"] === c.name
        ? nodes[index]
        : nodes.find((n) => n["@_name"] === c.name);
    return mergeOwnFieldsFromNode(node, c);
  });
}
