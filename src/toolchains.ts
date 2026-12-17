import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { Kind } from "./model";

export const TOOLCHAIN_KINDS = ["java", "go", "rust", "python", "node"] as const;
export type ToolchainKind = (typeof TOOLCHAIN_KINDS)[number];
export type ToolchainPaths = Partial<Record<ToolchainKind, string[]>>;
export interface Toolchain {
  kind: ToolchainKind;
  path: string;
  version: string;
  sources: string[];
  error?: string;
  sdkName?: string;
  javaHome?: string;
  toolchainName?: string;
}

export interface ToolchainCandidate {
  kind: ToolchainKind;
  path: string;
  source: string;
  sdkName?: string;
}

export function toolchainKind(kind: Kind): ToolchainKind | undefined {
  if (kind === "typescript" || kind === "npm") return "node";
  return TOOLCHAIN_KINDS.includes(kind as ToolchainKind) ? kind as ToolchainKind : undefined;
}

export function expandToolchainPath(value: string, home = os.homedir()): string {
  const expanded = value.trim().replace(/^~(?=$|[\\/])/, home)
    .replace(/\$USER_HOME\$|\$\{HOME\}|\$HOME|%USERPROFILE%/g, home);
  if (!path.isAbsolute(expanded) || expanded.includes("\0"))
    throw new Error("请输入工具安装目录或可执行文件的绝对路径（支持 ~）");
  return path.normalize(expanded);
}

const binary = (kind: ToolchainKind) => ({ java: "java", go: "go", rust: "cargo", python: "python", node: "node" })[kind];

export function rustupToolchainName(executablePath: string): string | undefined {
  return /[/\\]toolchains[/\\]([^/\\]+)[/\\]bin[/\\]cargo(?:\.exe)?$/i.exec(executablePath)?.[1];
}

// Accept an executable, its bin directory, or an unpacked installation directory.
export async function resolveToolchain(kind: ToolchainKind, value: string): Promise<string> {
  const base = expandToolchainPath(value);
  // Fast fail when base itself does not exist: avoids 3-5 redundant child stat syscalls on missing PATH entries.
  const baseStat = await fs.stat(base).catch(() => undefined);
  if (!baseStat) {
    throw new Error(`路径中找不到可执行的 ${binary(kind)}: ${base}`);
  }
  const names = kind === "python" ? ["python3", "python"] : [binary(kind)];
  const candidates = baseStat.isFile() ? [base] : [];
  if (baseStat.isDirectory()) {
    for (const name of names) {
      const executable = name + (process.platform === "win32" ? ".exe" : "");
      candidates.push(path.join(base, executable), path.join(base, "bin", executable));
      if (kind === "java") candidates.push(path.join(base, "Contents", "Home", "bin", executable));
      if (kind === "go") candidates.push(path.join(base, "libexec", "bin", executable));
      if (kind === "python" && process.platform === "win32") candidates.push(path.join(base, "Scripts", executable));
    }
  }
  for (const candidate of candidates) {
    try {
      if (candidate !== base && !(await fs.stat(candidate)).isFile()) continue;
      await fs.access(candidate, process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
      if (kind === "java" && process.platform === "darwin" && candidate === "/usr/bin/java") {
        const home = await new Promise<string>((resolve, reject) => {
          execFile("/usr/libexec/java_home", [], { timeout: 1500, maxBuffer: 4096 },
            (error, stdout) => error ? reject(error) : resolve(stdout.trim()));
        });
        return await fs.realpath(path.join(home, "bin", "java"));
      }
      return kind === "java" || kind === "go" || kind === "node" ? await fs.realpath(candidate) : candidate;
    } catch { /* try another installation layout */ }
  }
  throw new Error(`路径中找不到可执行的 ${binary(kind)}: ${base}`);
}

const probeCache = new Map<string, { mtimeMs: number; version: string }>();
const negativeProbeCache = new Map<string, { ts: number; message: string }>();
const inflightProbes = new Map<string, Promise<string>>();
const MAX_PROBE_CACHE = 128;
const NEGATIVE_PROBE_TTL_MS = 30_000;

export function clearToolchainProbeCache(): void {
  probeCache.clear();
  negativeProbeCache.clear();
}

async function readJavaReleaseVersion(javaExecutable: string): Promise<string | undefined> {
  try {
    const javaHome = path.dirname(path.dirname(javaExecutable));
    const text = await fs.readFile(path.join(javaHome, "release"), "utf8");
    const match = /^JAVA_VERSION="([\d][\w.+-]*)"/m.exec(text);
    return match?.[1];
  } catch {
    return undefined;
  }
}

async function probeResolvedExecutable(kind: ToolchainKind, executable: string): Promise<string> {
  const stat = await fs.stat(executable).catch(() => undefined);
  const mtimeMs = stat?.mtimeMs ?? 0;
  const cacheKey = `${kind}:${executable}`;
  const cached = probeCache.get(cacheKey);
  if (cached && mtimeMs > 0 && cached.mtimeMs === mtimeMs) {
    return cached.version;
  }
  const neg = negativeProbeCache.get(cacheKey);
  if (neg && Date.now() - neg.ts < NEGATIVE_PROBE_TTL_MS) {
    throw new Error(neg.message);
  }
  const inflight = inflightProbes.get(cacheKey);
  if (inflight) return inflight;

  const task = (async () => {
    try {
      if (kind === "java") {
        const fastVersion = await readJavaReleaseVersion(executable);
        if (fastVersion) {
          if (mtimeMs > 0) {
            if (probeCache.size >= MAX_PROBE_CACHE) {
              const firstKey = probeCache.keys().next().value;
              if (firstKey !== undefined) probeCache.delete(firstKey);
            }
            probeCache.set(cacheKey, { mtimeMs, version: fastVersion });
          }
          return fastVersion;
        }
      }
      const args = kind === "java" ? ["-version"] : kind === "go" ? ["version"] : ["--version"];
      const outputOf = (command: string, params: string[]) => new Promise<string>((resolve, reject) => {
        execFile(command, params, {
          timeout: 2500, maxBuffer: 32 * 1024, windowsHide: true,
          env: { ...process.env, ...(kind === "go" ? { GOTOOLCHAIN: "local" } : {}), ...(kind === "rust" ? { RUSTUP_AUTO_INSTALL: "0" } : {}) },
        }, (error, stdout, stderr) => error ? reject(new Error(`无法检测版本: ${error.message}`)) : resolve(`${stdout}\n${stderr}`.trim()));
      });
      let output: string;
      if (kind === "rust") {
        const rustcPath = path.join(path.dirname(executable), process.platform === "win32" ? "rustc.exe" : "rustc");
        const [cargoOut, rustcOut] = await Promise.all([
          outputOf(executable, args),
          outputOf(rustcPath, ["--version"]),
        ]);
        if (!/\bcargo\s+\d/.test(cargoOut)) throw new Error("该路径不是有效的 Cargo 安装");
        output = rustcOut;
      } else {
        output = await outputOf(executable, args);
      }
      const pattern = kind === "java" ? /(?:openjdk|java)\s+(?:version\s+)?"?([\d][\w.+-]*)/i
        : kind === "go" ? /\bgo version go([\w.+-]+)/
        : kind === "rust" ? /\brustc\s+([\w.+-]+)/
        : kind === "python" ? /\bPython\s+([\w.+-]+)/ : /^(v?\d[\w.+-]*)$/m;
      const version = pattern.exec(output)?.[1];
      if (!version) throw new Error(`该路径不是有效的 ${kind} 安装`);
      const normalized = version.replace(/^v/, "");
      if (mtimeMs > 0) {
        if (probeCache.size >= MAX_PROBE_CACHE) {
          const firstKey = probeCache.keys().next().value;
          if (firstKey !== undefined) probeCache.delete(firstKey);
        }
        probeCache.set(cacheKey, { mtimeMs, version: normalized });
      }
      negativeProbeCache.delete(cacheKey);
      return normalized;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (negativeProbeCache.size >= MAX_PROBE_CACHE) {
        const firstKey = negativeProbeCache.keys().next().value;
        if (firstKey !== undefined) negativeProbeCache.delete(firstKey);
      }
      negativeProbeCache.set(cacheKey, { ts: Date.now(), message });
      throw error;
    }
  })();

  inflightProbes.set(cacheKey, task);
  try {
    return await task;
  } finally {
    inflightProbes.delete(cacheKey);
  }
}

export async function probeToolchain(kind: ToolchainKind, value: string): Promise<string> {
  const executable = await resolveToolchain(kind, value);
  return probeResolvedExecutable(kind, executable);
}

export interface ScanOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  system?: boolean;
  roots?: string[];
  extraCandidates?: ToolchainCandidate[] | Promise<ToolchainCandidate[]>;
}

export async function scanToolchains(saved: ToolchainPaths = {}, options: ScanOptions = {}): Promise<Toolchain[]> {
  const home = options.home ?? os.homedir();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const candidates: ToolchainCandidate[] = [];
  const add = (kind: ToolchainKind, location: string | undefined, source: string, sdkName?: string) => {
    if (location && path.isAbsolute(location)) candidates.push({ kind, path: location, source, sdkName });
  };
  const children = async (directory: string): Promise<string[]> => {
    try { return (await fs.readdir(directory)).map(name => path.join(directory, name)); }
    catch { return []; }
  };
  const installations = async (kind: ToolchainKind, directory: string, source: string, suffix = "") => {
    for (const location of await children(directory)) add(kind, path.join(location, suffix), source);
  };
  const extraTask = Promise.resolve(options.extraCandidates ?? []).then((extras) => {
    for (const extra of extras) add(extra.kind, extra.path, extra.source, extra.sdkName);
  });
  for (const kind of TOOLCHAIN_KINDS) {
    for (const location of saved[kind] ?? []) {
      if (typeof location !== "string") continue;
      try { add(kind, expandToolchainPath(location, home), "自定义"); } catch { /* invalid manual settings */ }
    }
    for (const directory of (env.PATH ?? env.Path ?? "").split(platform === "win32" ? ";" : ":")) {
      if (!path.isAbsolute(directory)) continue;
      const names = kind === "python" ? ["python3", "python"] : [binary(kind)];
      for (const name of names) add(kind, path.join(directory, name + (platform === "win32" ? ".exe" : "")), "PATH");
    }
  }
  for (const root of options.roots ?? []) {
    for (const venv of [".venv", "venv", ".virtualenv", "env"]) {
      add("python", path.join(root, venv), "项目虚拟环境");
    }
  }
  add("java", env.JAVA_HOME, "JAVA_HOME");
  add("java", env.JDK_HOME, "JDK_HOME");
  add("go", env.GOROOT, "GOROOT");
  add("go", path.join(home, "go"), "Go 官方安装");
  add("rust", env.CARGO_HOME ?? path.join(home, ".cargo"), "rustup / Cargo");
  const condaRoots = [
    env.CONDA_PREFIX,
    path.join(home, "miniconda3"),
    path.join(home, "anaconda3"),
    path.join(home, "miniforge3"),
    path.join(home, "mambaforge"),
    ...(options.system !== false ? ["/opt/miniconda3", "/opt/anaconda3", "/opt/homebrew/Caskroom/miniconda/base"] : []),
  ].filter(Boolean) as string[];
  for (const condaRoot of new Set(condaRoots)) {
    add("python", condaRoot, "Conda");
  }
  const miseDir = env.MISE_DATA_DIR ?? path.join(home, ".local", "share", "mise");
  await Promise.all([
    extraTask,
    installations("java", path.join(home, ".sdkman", "candidates", "java"), "SDKMAN"),
    installations("java", path.join(home, "Library", "Java", "JavaVirtualMachines"), "JDK"),
    installations("java", path.join(home, ".jdks"), "JDK"),
    installations("java", path.join(env.JENV_ROOT ?? path.join(home, ".jenv"), "versions"), "jenv"),
    installations("node", path.join(env.NVM_DIR ?? path.join(home, ".nvm"), "versions", "node"), "nvm"),
    installations("node", env.NVM_HOME ?? path.join(home, "AppData", "Roaming", "nvm"), "nvm"),
    installations("node", path.join(env.FNM_DIR ?? path.join(home, ".local", "share", "fnm"), "node-versions"), "fnm", "installation"),
    installations("node", path.join(home, "Library", "Application Support", "fnm", "node-versions"), "fnm", "installation"),
    installations("node", path.join(env.VOLTA_HOME ?? path.join(home, ".volta"), "tools", "image", "node"), "Volta"),
    installations("go", path.join(home, "sdk"), "Go SDK"),
    installations("go", path.join(env.GVM_ROOT ?? path.join(home, ".gvm"), "gos"), "gvm"),
    installations("go", path.join(env.GOENV_ROOT ?? path.join(home, ".goenv"), "versions"), "goenv"),
    installations("rust", path.join(env.RUSTUP_HOME ?? path.join(home, ".rustup"), "toolchains"), "rustup"),
    installations("python", path.join(env.PYENV_ROOT ?? path.join(home, ".pyenv"), "versions"), "pyenv"),
    installations("python", path.join(home, ".local", "share", "uv", "python"), "uv"),
    ...Array.from(new Set(condaRoots)).map(condaRoot => installations("python", path.join(condaRoot, "envs"), "Conda")),
    ...TOOLCHAIN_KINDS.map(kind => installations(kind, path.join(home, ".asdf", "installs", ({ java: "java", go: "golang", rust: "rust", python: "python", node: "nodejs" })[kind]), "asdf")),
    ...TOOLCHAIN_KINDS.map(kind => installations(kind, path.join(miseDir, "installs", ({ java: "java", go: "go", rust: "rust", python: "python", node: "node" })[kind]), "mise")),
  ]);
  if (options.system !== false) {
    const brewPrefixes = [...new Set([env.HOMEBREW_PREFIX, "/opt/homebrew", "/usr/local", "/home/linuxbrew/.linuxbrew"].filter(Boolean) as string[])];
    await Promise.all(brewPrefixes.map(async (prefix) => {
      const [optFormulas, cellarFormulas] = await Promise.all([
        children(path.join(prefix, "opt")),
        children(path.join(prefix, "Cellar")),
      ]);
      const matched: Array<{ formula: string; kind: ToolchainKind; isCellar: boolean }> = [];
      for (const [list, isCellar] of [[optFormulas, false], [cellarFormulas, true]] as const) {
        for (const formula of list) {
          const name = path.basename(formula);
          const kind = /^(openjdk|temurin)/.test(name) ? "java" : /^node(?:@|$)/.test(name) ? "node"
            : /^go(?:@|$)/.test(name) ? "go" : /^rust(?:@|$)/.test(name) ? "rust"
            : /^python(?:@|$)/.test(name) ? "python" : undefined;
          if (kind) matched.push({ formula, kind, isCellar });
        }
      }
      await Promise.all(matched.map(async ({ formula, kind, isCellar }) => {
        const locations = isCellar ? await children(formula) : [formula];
        for (const location of locations) {
          add(kind, location, "Homebrew");
          if (kind === "java") add(kind, path.join(location, "libexec", "openjdk.jdk", "Contents", "Home"), "Homebrew");
          if (kind === "go") add(kind, path.join(location, "libexec"), "Homebrew");
          if (kind === "python") add(kind, path.join(location, "libexec", "bin"), "Homebrew");
        }
      }));
    }));
    await Promise.all([
      installations("java", "/Library/Java/JavaVirtualMachines", "JDK"),
      installations("java", "/usr/lib/jvm", "JDK"),
      installations("python", "/Library/Frameworks/Python.framework/Versions", "Python 官方安装"),
      installations("node", "/usr/local/n/versions/node", "n"),
    ]);
    add("go", "/usr/local/go", "Go 官方安装");
    if (platform === "win32") {
      const programFiles = env.ProgramFiles ?? "C:\\Program Files";
      add("node", path.join(programFiles, "nodejs"), "Node 官方安装");
      add("go", path.join(programFiles, "Go"), "Go 官方安装");
      await Promise.all([
        installations("java", path.join(programFiles, "Java"), "JDK"),
        installations("java", path.join(programFiles, "Eclipse Adoptium"), "JDK"),
        installations("python", path.join(home, "AppData", "Local", "Programs", "Python"), "Python 官方安装"),
      ]);
    }
  }
  // Pre-deduplicate raw candidate paths to avoid redundant stat/resolve calls.
  const dedupedCandidates: Array<{ kind: ToolchainKind; path: string; sources: string[]; sdkName?: string }> = [];
  const rawIndex = new Map<string, { kind: ToolchainKind; path: string; sources: string[]; sdkName?: string }>();
  for (const c of candidates) {
    const norm = path.normalize(c.path);
    const key = `${c.kind}:${platform === "win32" ? norm.toLowerCase() : norm}`;
    const prev = rawIndex.get(key);
    if (prev) {
      if (!prev.sources.includes(c.source)) prev.sources.push(c.source);
      if (c.sdkName && !prev.sdkName) prev.sdkName = c.sdkName;
    } else {
      const entry = { kind: c.kind, path: norm, sources: [c.source], sdkName: c.sdkName };
      rawIndex.set(key, entry);
      dedupedCandidates.push(entry);
    }
  }
  const found = new Map<string, Toolchain>();
  let cursor = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (cursor < dedupedCandidates.length) {
      const candidate = dedupedCandidates[cursor++];
      try {
        const executable = await resolveToolchain(candidate.kind, candidate.path);
        // Keep rustup shims and Python virtualenvs distinct, while deduplicating python/python3 in the same bin dir.
        const real = candidate.kind === "rust" ? executable : await fs.realpath(executable);
        const canonical = candidate.kind === "python" ? `${path.dirname(executable)}|${real}` : real;
        const key = `${candidate.kind}:${platform === "win32" ? canonical.toLowerCase() : canonical}`;
        const existing = found.get(key);
        if (existing) {
          for (const src of candidate.sources) {
            if (!existing.sources.includes(src)) existing.sources.push(src);
          }
          if (candidate.sdkName && !existing.sdkName) existing.sdkName = candidate.sdkName;
          continue;
        }
        const tcName = candidate.kind === "rust" ? rustupToolchainName(executable) : undefined;
        const item: Toolchain = {
          kind: candidate.kind,
          path: executable,
          version: "",
          sources: [...candidate.sources],
          ...(candidate.sdkName ? { sdkName: candidate.sdkName } : {}),
          ...(tcName ? { toolchainName: tcName } : {}),
          ...(candidate.kind === "java" ? { javaHome: path.dirname(path.dirname(executable)) } : {}),
        };
        found.set(key, item);
        try { item.version = await probeResolvedExecutable(candidate.kind, executable); }
        catch (error) { item.error = (error as Error).message; }
      } catch (error) {
        if (candidate.sources.includes("自定义")) found.set(`${candidate.kind}:${candidate.path}`, {
          kind: candidate.kind, path: candidate.path, version: "", sources: ["自定义"], error: (error as Error).message,
        });
      }
    }
  }));
  return [...found.values()].filter(item => !item.error || item.sources.includes("自定义"))
    .sort((a, b) => a.kind.localeCompare(b.kind) || b.version.localeCompare(a.version, undefined, { numeric: true }) || a.path.localeCompare(b.path));
}
