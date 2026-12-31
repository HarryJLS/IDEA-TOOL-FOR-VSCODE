import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { dotSuffixes, type ConstantReferenceRequest } from "./routeSearch";
import { fileSource, listZipEntries, parseClassConstants, readZipEntryData } from "./routeJarConstants";

/**
 * 解析定义在 jar 依赖中的字符串常量。
 *
 * 工作区内的常量由 `routeParsers` 直接从源码收集，但企业项目里路由前缀常写在一个
 * 独立的 share 模块中（`Constants.ServiceMappingPath.X`），编译后只存在于本地 Maven /
 * Gradle 仓库的 jar 里。这里按「引用 -> 候选类 -> jar 条目 -> class 常量池」的顺序
 * 兜底解析，让路由检索与一键复制拿到真实路径而不是 `{常量名}` 占位符。
 *
 * 本模块不引用 `vscode`，只依赖 Node 内置模块，便于单元测试。
 */

/** 引用可能指向的类与字段。 */
export interface ClassFieldTarget {
  /** class 内部名，例如 `com/zhongan/.../Constants$ServiceMappingPath`。 */
  internalClassName: string;
  field: string;
}

export interface ExternalConstantResolverOptions {
  /** 额外的 jar 仓库根目录或单个 jar 文件；与自动发现的仓库合并。 */
  repositories?: readonly string[];
  /** 是否自动发现本机 Maven 本地仓库与 Gradle 缓存，默认 true。 */
  autoDiscover?: boolean;
  /** 单次全量扫描的时间预算（毫秒），超时后使用已扫描到的结果。 */
  scanBudgetMs?: number;
  /** 类索引与解析结果的缓存时长（毫秒）。 */
  cacheTtlMs?: number;
  /** 最多扫描的 jar 数量，避免异常仓库拖垮扩展宿主。 */
  maxJars?: number;
  /** 并发扫描的 jar 数量。 */
  concurrency?: number;
  /** 用户主目录，测试用；默认 `os.homedir()`。 */
  homeDir?: string;
  /** 诊断/测试钩子：每实际打开一个 jar 回调一次，用于统计扫描范围。 */
  onScanJar?: (jar: string) => void;
  /** 类索引缓存文件；提供后扫描结果（含「已确认不存在」的类）会持久化，跨会话复用。 */
  cacheFile?: string;
  /** 持久化缓存有效期（毫秒），默认 24 小时。 */
  persistedTtlMs?: number;
  /** 缓存键附加盐（如 pom 依赖声明摘要）：变化时内存与磁盘索引一并失效。 */
  cacheSalt?: string;
}

interface JarHit {
  jar: string;
  artifactId?: string;
  version?: string;
  mtime: number;
}

const IDENTIFIER_CHAIN_RE = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;
const DEFAULT_SCAN_BUDGET_MS = 4000;
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MAX_JARS = 40_000;
const DEFAULT_CONCURRENCY = 16;
/** 同一个类命中多个 jar 时最多尝试的 jar 数量。 */
const MAX_JAR_ATTEMPTS = 3;
/** 上次扫描因超时未完成时，距离下次重试的最小间隔。 */
const INCOMPLETE_SCAN_RETRY_MS = 30_000;
/** 持久化索引结构版本，结构变化时旧缓存自动失效。 */
const PERSISTED_INDEX_VERSION = 1;
const DEFAULT_PERSISTED_TTL_MS = 24 * 60 * 60 * 1000;

interface PersistedIndex {
  version: number;
  rootsKey: string;
  scannedAt: number;
  index: Record<string, JarHit[]>;
  /** 已确认扫描过的类名（含确认不存在的），避免对找不到的常量反复全量扫描。 */
  coveredNames: string[];
}
const JAR_NAME_RE = /\.jar$/i;
const SKIPPED_JAR_SUFFIXES = ["-sources.jar", "-javadoc.jar", "-tests.jar"];

/** 类名 / 嵌套类名片段以大写、下划线或 $ 开头，包名片段以小写开头。 */
function isClassSegment(segment: string): boolean {
  return /^[A-Z_$]/.test(segment);
}

/** 把 `com.foo.Outer.Inner` 形式的限定名转换成 class 内部名 `com/foo/Outer$Inner`。 */
export function toInternalClassName(dottedPath: string): string | undefined {
  const segments = dottedPath.split(".").filter(Boolean);
  if (!segments.length) return undefined;
  let index = 0;
  while (index < segments.length && !isClassSegment(segments[index])) index++;
  if (index >= segments.length) return undefined;
  const packageSegments = segments.slice(0, index);
  const classSegments = segments.slice(index);
  return [...packageSegments, classSegments.join("$")].join("/");
}

/** 把「类链 + 字段」的点分路径拆成候选类与字段。 */
function targetsFromPath(fullPath: string): ClassFieldTarget[] {
  const segments = fullPath.split(".").filter(Boolean);
  if (segments.length < 2) return [];
  const field = segments[segments.length - 1];
  const internalClassName = toInternalClassName(segments.slice(0, -1).join("."));
  return internalClassName ? [{ internalClassName, field }] : [];
}

/**
 * 计算一个常量引用可能对应的类与字段。
 *
 * 只在能确定全限定名时才返回候选（导入别名、全限定引用、同包兜底），
 * 避免把无法定位的引用错配到仓库里同名的其他类。
 */
export function classTargetsForRef(
  ref: string,
  aliases?: Record<string, string>,
  packageName?: string,
): ClassFieldTarget[] {
  const normalized = ref.trim().replace(/\s*\.\s*/g, ".");
  if (!IDENTIFIER_CHAIN_RE.test(normalized)) return [];
  const segments = normalized.split(".");
  const targets: ClassFieldTarget[] = [];
  const push = (candidates: ClassFieldTarget[]): void => {
    for (const candidate of candidates) {
      const exists = targets.some(
        (target) =>
          target.internalClassName === candidate.internalClassName && target.field === candidate.field,
      );
      if (!exists) targets.push(candidate);
    }
  };

  let aliasMatched = false;
  if (aliases) {
    for (let length = segments.length; length >= 1; length--) {
      const prefix = segments.slice(0, length).join(".");
      const alias = aliases[prefix];
      if (!alias) continue;
      const rest = segments.slice(length);
      const base = alias.endsWith(".*") ? alias.slice(0, -2) : alias;
      if (!base) continue;
      // 引用就是别名本身（如 `import static Foo.BAR`）时，别名值本身即「类链 + 字段」
      const candidates = targetsFromPath(rest.length ? [base, ...rest].join(".") : base);
      if (candidates.length) aliasMatched = true;
      push(candidates);
    }
    // `import static Foo.*`：没有更具体的导入命中时，按通配导入的类展开
    const wildcard = aliases["*"];
    if (!aliasMatched && wildcard?.endsWith(".*")) {
      push(targetsFromPath(`${wildcard.slice(0, -2)}.${normalized}`));
    }
  }
  // 代码里直接写全限定名（首段是包名）的情况
  if (segments.length >= 2 && !isClassSegment(segments[0])) push(targetsFromPath(normalized));
  // 同包内未显式导入的常量类
  if (packageName) push(targetsFromPath(`${packageName}.${normalized}`));
  return targets;
}

/** 一个引用在外部常量表里需要登记的全部键（含别名展开与逐级后缀）。 */
function externalKeysForRef(
  ref: string,
  aliases?: Record<string, string>,
  packageName?: string,
): string[] {
  const normalized = ref.trim().replace(/\s*\.\s*/g, ".");
  const paths = new Set<string>([normalized]);
  const segments = normalized.split(".");
  if (aliases) {
    for (let length = segments.length; length >= 1; length--) {
      const prefix = segments.slice(0, length).join(".");
      const alias = aliases[prefix];
      if (!alias) continue;
      const rest = segments.slice(length);
      const base = alias.endsWith(".*") ? alias.slice(0, -2) : alias;
      if (base) paths.add(rest.length ? [base, ...rest].join(".") : base);
    }
    const wildcard = aliases["*"];
    if (wildcard?.endsWith(".*")) paths.add(`${wildcard.slice(0, -2)}.${normalized}`);
  }
  if (packageName) paths.add(`${packageName}.${normalized}`);

  const keys = new Set<string>();
  for (const value of paths) {
    keys.add(value);
    for (const suffix of dotSuffixes(value)) {
      // 只保留以类名开头的后缀（如 `Constants.X`），避免注册无意义的包名前缀
      if (isClassSegment(suffix.slice(0, suffix.indexOf(".")))) keys.add(suffix);
    }
  }
  return [...keys];
}

export interface MavenDependency {
  groupId?: string;
  artifactId: string;
  version?: string;
}

export interface ParsedMavenPom {
  properties: Record<string, string>;
  dependencies: MavenDependency[];
}

/** 用 pom 的 `<properties>` 替换 `${...}` 占位，无法解析的占位返回 undefined。 */
function interpolate(value: string, properties: Record<string, string>): string | undefined {
  let result = value.trim();
  for (let pass = 0; pass < 5 && result.includes("${"); pass++) {
    const next = result.replace(/\$\{([^}]+)\}/g, (match, name: string) => {
      const replacement = properties[name.trim()];
      return replacement === undefined ? match : replacement;
    });
    if (next === result) break;
    result = next;
  }
  return result.includes("${") ? undefined : result;
}

/** 解析 pom.xml 中的属性与依赖声明，用于优先挑选与项目一致的 jar 版本。 */
export function parseMavenPom(text: string): ParsedMavenPom {
  const properties: Record<string, string> = {};
  for (const block of text.matchAll(/<properties>([\s\S]*?)<\/properties>/g)) {
    for (const entry of block[1].matchAll(/<([A-Za-z_][\w.-]*)>([^<]*)<\/\1>/g)) {
      properties[entry[1]] = entry[2].trim();
    }
  }

  const dependencies: MavenDependency[] = [];
  for (const block of text.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)) {
    const body = block[1];
    const artifactId = /<artifactId>\s*([^<\s]+)\s*<\/artifactId>/.exec(body)?.[1];
    if (!artifactId) continue;
    // test 作用域的依赖不会出现在运行时类路径上，跳过以免选错 jar
    const scope = /<scope>\s*([^<\s]+)\s*<\/scope>/.exec(body)?.[1];
    if (scope === "test") continue;
    const groupId = /<groupId>\s*([^<\s]+)\s*<\/groupId>/.exec(body)?.[1];
    const rawVersion = /<version>\s*([^<\s]+)\s*<\/version>/.exec(body)?.[1];
    const version = rawVersion ? interpolate(rawVersion, properties) : undefined;
    dependencies.push({ groupId, artifactId, version });
  }
  return { properties, dependencies };
}

/** 从多个 pom 中汇总 artifactId -> version，优先保留声明了明确版本的依赖。 */
export function collectPreferredVersions(poms: readonly ParsedMavenPom[]): Map<string, string> {
  const preferred = new Map<string, string>();
  for (const pom of poms) {
    for (const dependency of pom.dependencies) {
      if (!dependency.version) continue;
      const existing = preferred.get(dependency.artifactId);
      if (existing === undefined || existing === dependency.version) {
        preferred.set(dependency.artifactId, dependency.version);
      }
    }
  }
  return preferred;
}

/** 汇总 pom 中声明的依赖（含 groupId / version），用于直接定位 jar；按 groupId+artifactId+version 去重。 */
export function collectPreferredDependencies(poms: readonly ParsedMavenPom[]): MavenDependency[] {
  const seen = new Set<string>();
  const dependencies: MavenDependency[] = [];
  for (const pom of poms) {
    for (const dependency of pom.dependencies) {
      const key = `${dependency.groupId ?? ""}:${dependency.artifactId}:${dependency.version ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      dependencies.push(dependency);
    }
  }
  return dependencies;
}

/** 自然序比较版本号，`1.0.110` > `1.0.9`。 */
export function compareVersions(a: string, b: string): number {
  const tokenize = (value: string): Array<string | number> =>
    value.split(/[.\-_+]/).map((part) => (/^\d+$/.test(part) ? Number(part) : part.toLowerCase()));
  const left = tokenize(a);
  const right = tokenize(b);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const l = left[i];
    const r = right[i];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    if (typeof l === "number" && typeof r === "number") {
      if (l !== r) return l - r;
      continue;
    }
    const ls = String(l);
    const rs = String(r);
    if (ls !== rs) return ls < rs ? -1 : 1;
  }
  return 0;
}

/** 从 jar 文件名推断 artifactId 与 version（`<artifactId>-<version>.jar`）。 */
function parseJarCoordinates(jar: string): { artifactId?: string; version?: string } {
  const base = path.basename(jar, ".jar");
  const match = /^(.*?)-(\d[\w.\-+]*)$/.exec(base);
  if (!match) return {};
  return { artifactId: match[1], version: match[2] };
}

/** 展开 `~` 与 `${user.home}`，让配置与 settings.xml 里的路径可直接使用。 */
function expandHome(value: string, homeDir: string): string {
  const expanded = value.replace(/\$\{user\.home\}/g, homeDir);
  if (expanded === "~") return homeDir;
  if (expanded.startsWith("~/")) return path.join(homeDir, expanded.slice(2));
  return expanded;
}

/** 自动发现本机 Maven 本地仓库与 Gradle 依赖缓存目录。 */
export async function discoverJarRepositories(options: ExternalConstantResolverOptions = {}): Promise<string[]> {
  const homeDir = options.homeDir ?? os.homedir();
  const roots: string[] = [];
  for (const repository of options.repositories ?? []) {
    if (repository.trim()) roots.push(expandHome(repository.trim(), homeDir));
  }
  if (options.autoDiscover !== false) {
    try {
      // settings.xml 里的 localRepository 才是 Maven 真正使用的仓库目录；
      // 先去掉注释，避免取到注释里的示例路径
      const settings = await fsp.readFile(path.join(homeDir, ".m2", "settings.xml"), "utf8");
      const effective = settings.replace(/<!--[\s\S]*?-->/g, "");
      for (const match of effective.matchAll(/<localRepository>\s*([^<]+?)\s*<\/localRepository>/g)) {
        roots.push(expandHome(match[1], homeDir));
      }
    } catch {
      // 没有 settings.xml 时回退到默认的 ~/.m2/repository
    }
    roots.push(path.join(homeDir, ".m2", "repository"));
    roots.push(path.join(homeDir, ".gradle", "caches", "modules-2", "files-2.1"));
  }

  const unique: string[] = [];
  for (const root of roots) {
    if (unique.includes(root)) continue;
    try {
      // 只保留真实存在的路径，避免对不存在的仓库反复 stat
      await fsp.stat(root);
      unique.push(root);
    } catch {
      // 路径不存在：忽略
    }
  }
  return unique;
}

/** 递归收集根目录下的 jar 文件；根本身也可以是单个 jar。 */
async function collectJarFiles(roots: readonly string[], maxJars: number): Promise<string[]> {
  const jars: string[] = [];
  const visited = new Set<string>();
  const queue = [...roots];
  while (queue.length && jars.length < maxJars) {
    const current = queue.pop()!;
    if (visited.has(current)) continue;
    visited.add(current);
    let stats;
    try {
      stats = await fsp.stat(current);
    } catch {
      continue;
    }
    if (stats.isFile()) {
      if (JAR_NAME_RE.test(current) && !SKIPPED_JAR_SUFFIXES.some((suffix) => current.endsWith(suffix))) {
        jars.push(current);
      }
      continue;
    }
    if (!stats.isDirectory()) continue;
    let entries;
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) queue.push(full);
      else if (
        entry.isFile() &&
        JAR_NAME_RE.test(entry.name) &&
        !SKIPPED_JAR_SUFFIXES.some((suffix) => entry.name.endsWith(suffix))
      ) {
        jars.push(full);
        if (jars.length >= maxJars) break;
      }
    }
  }
  return jars;
}

/**
 * 外部常量解析器：按需扫描本机 jar 仓库，把工作区外定义的字符串常量补齐到路由解析中。
 *
 * 扫描结果（类 -> jar 列表、类字段表、引用结果）都带缓存，默认 10 分钟内不会重复扫描，
 * 因此只有在真的出现未解析常量时才会付出一次性的仓库扫描成本。
 */

/** 引用级缓存键：同一引用在不同导入上下文下可能指向不同的类。 */
function cacheKeyFor(ref: string, request: ConstantReferenceRequest): string {
  return `${ref}|${JSON.stringify(request.aliases ?? {})}|${request.packageName ?? ""}`;
}

export class ExternalConstantResolver {
  private readonly options: ExternalConstantResolverOptions;
  private preferredVersions = new Map<string, string>();
  /** pom 声明的依赖（含 groupId / version），用于优先直接定位 jar。 */
  private preferredDependencies: MavenDependency[] = [];
  private rootsKey = "";
  private scannedAt = 0;
  private scanCompleted = false;
  /** 类 -> 包含该类的 jar 列表。 */
  private classIndex = new Map<string, JarHit[]>();
  /** 当前索引已覆盖（扫描过）的类名，避免同一缓存周期内重复扫描。 */
  private coveredNames = new Set<string>();
  private classFields = new Map<string, Map<string, string>>();
  /** 只缓存解析成功的引用：未找到的引用不缓存，补扫后仍有机会命中。 */
  private refCache = new Map<string, { at: number; value: string }>();
  private indexPromise: { promise: Promise<void>; wanted: Set<string> } | undefined;
  /** invalidate 之后不再读取磁盘缓存，避免异步删除缓存文件时出现竞态。 */
  private persistedDisabled = false;

  constructor(options: ExternalConstantResolverOptions = {}) {
    this.options = options;
  }

  /** pom 中声明的依赖版本，命中同名 artifact 时优先使用。 */
  setPreferredVersions(preferred: ReadonlyMap<string, string>): void {
    this.preferredVersions = new Map(preferred);
  }

  /** pom 中声明的依赖：既用于挑选版本，也用于直接定位 jar，避免全量扫描仓库。 */
  setPreferredDependencies(dependencies: readonly MavenDependency[]): void {
    this.preferredDependencies = [...dependencies];
    const versions = new Map<string, string>();
    for (const dependency of dependencies) {
      if (dependency.version && !versions.has(dependency.artifactId)) {
        versions.set(dependency.artifactId, dependency.version);
      }
    }
    this.preferredVersions = versions;
  }

  /** Maven 布局下声明依赖的 jar 精确路径：`<root>/<groupId>/<artifactId>/<version>/<artifactId>-<version>.jar`。 */
  private declaredJarFiles(root: string): string[] {
    const files: string[] = [];
    for (const dependency of this.preferredDependencies) {
      if (!dependency.groupId || !dependency.version) continue;
      const directory = path.join(
        root,
        ...dependency.groupId.split("."),
        dependency.artifactId,
        dependency.version,
      );
      files.push(path.join(directory, `${dependency.artifactId}-${dependency.version}.jar`));
    }
    return files;
  }

  /** 声明依赖的目录：兼容 Gradle 布局与未声明版本（依赖版本由父 pom 管理）的情况。 */
  private declaredDirectories(root: string): string[] {
    const directories: string[] = [];
    for (const dependency of this.preferredDependencies) {
      if (!dependency.groupId) continue;
      const directory = path.join(root, ...dependency.groupId.split("."), dependency.artifactId);
      if (!directories.includes(directory)) directories.push(directory);
    }
    return directories;
  }

  /**
   * 按类包名前缀推导仓库子目录：Maven 仓库里 jar 基本都放在与包名同前缀的 groupId 目录下，
   * 先扫 `<root>/<前两段>`（如 `com/zhongan`）再退到 `<root>/<第一段>`，可跳过绝大部分无关 jar。
   */
  private packagePrefixDirectories(root: string, wanted: ReadonlySet<string>): string[] {
    const twoSegments: string[] = [];
    const oneSegment: string[] = [];
    for (const internalName of wanted) {
      const packageSegments = internalName.split("/").slice(0, -1);
      if (packageSegments.length >= 2) {
        const directory = path.join(root, packageSegments[0], packageSegments[1]);
        if (!twoSegments.includes(directory)) twoSegments.push(directory);
      }
      if (packageSegments.length >= 1) {
        const directory = path.join(root, packageSegments[0]);
        if (!oneSegment.includes(directory)) oneSegment.push(directory);
      }
    }
    return [...twoSegments, ...oneSegment.filter((directory) => !twoSegments.includes(directory))];
  }

  /** 清空缓存，配置或仓库变化后重新扫描。 */
  invalidate(): void {
    this.scannedAt = 0;
    this.scanCompleted = false;
    this.classIndex = new Map();
    this.coveredNames = new Set();
    this.classFields.clear();
    this.refCache.clear();
    this.indexPromise = undefined;
    const cacheFile = this.options.cacheFile;
    if (cacheFile) {
      // 手动刷新时磁盘缓存一并作废，保证下一次解析重新扫描仓库
      this.persistedDisabled = true;
      void fsp.rm(cacheFile, { force: true }).catch(() => undefined);
    }
  }

  /** 读取磁盘缓存：仓库未变且未过期时直接复用，免去重新扫描整个仓库。 */
  private async loadPersistedIndex(rootsKey: string, now: number): Promise<boolean> {
    const cacheFile = this.options.cacheFile;
    if (!cacheFile || this.persistedDisabled) return false;
    try {
      const raw = await fsp.readFile(cacheFile, "utf8");
      const parsed = JSON.parse(raw) as PersistedIndex;
      if (parsed?.version !== PERSISTED_INDEX_VERSION || parsed.rootsKey !== rootsKey) return false;
      const ttl = this.options.persistedTtlMs ?? DEFAULT_PERSISTED_TTL_MS;
      if (!(now - parsed.scannedAt < ttl)) return false;
      this.classIndex = new Map(Object.entries(parsed.index ?? {}));
      this.coveredNames = new Set(parsed.coveredNames ?? []);
      this.scannedAt = parsed.scannedAt;
      this.scanCompleted = true;
      this.rootsKey = rootsKey;
      return true;
    } catch {
      // 缓存缺失或损坏：按无缓存处理
      return false;
    }
  }

  /** 扫描完成后把索引写回磁盘；失败不影响本次解析结果。 */
  private async savePersistedIndex(): Promise<void> {
    const cacheFile = this.options.cacheFile;
    // 扫描未完成（超时）时结果不可信，不写缓存
    if (!cacheFile || !this.scanCompleted) return;
    try {
      await fsp.mkdir(path.dirname(cacheFile), { recursive: true });
      const payload: PersistedIndex = {
        version: PERSISTED_INDEX_VERSION,
        rootsKey: this.rootsKey,
        scannedAt: this.scannedAt,
        index: Object.fromEntries(this.classIndex),
        coveredNames: [...this.coveredNames],
      };
      const temporary = `${cacheFile}.tmp`;
      await fsp.writeFile(temporary, JSON.stringify(payload));
      await fsp.rename(temporary, cacheFile);
    } catch {
      // 缓存写入失败不影响解析结果
    }
  }

  /** 解析一批常量引用，返回「引用（含限定名与后缀形式）-> 常量值」。 */
  async resolve(requests: readonly ConstantReferenceRequest[]): Promise<Record<string, string>> {
    if (!requests.length) return {};
    const ttl = this.options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    const now = Date.now();

    const pending = new Map<string, { request: ConstantReferenceRequest; targets: ClassFieldTarget[] }>();
    const resolvedValues = new Map<string, string>();
    for (const request of requests) {
      const ref = request.ref.trim().replace(/\s*\.\s*/g, ".");
      if (!ref) continue;
      const cacheKey = cacheKeyFor(ref, request);
      const cached = this.refCache.get(cacheKey);
      if (cached && now - cached.at < ttl) {
        resolvedValues.set(cacheKey, cached.value);
        continue;
      }
      const targets = classTargetsForRef(ref, request.aliases, request.packageName);
      // 无法定位类（例如没有导入信息）时不猜测，保持未解析状态
      if (!targets.length) continue;
      pending.set(cacheKey, { request: { ...request, ref }, targets });
    }
    if (!pending.size) return this.buildResult(requests, resolvedValues, new Map());

    // 扫描（或复用缓存的）类索引，找到包含这些类的 jar
    await this.ensureClassIndex([...pending.values()].map((entry) => entry.targets));

    const freshValues = new Map<string, string>();
    for (const [cacheKey, entry] of pending) {
      const value = await this.resolveRequest(entry.targets);
      if (value === undefined) continue;
      this.refCache.set(cacheKey, { at: Date.now(), value });
      freshValues.set(cacheKey, value);
    }
    return this.buildResult(requests, resolvedValues, freshValues);
  }

  /** 把逐个请求的解析结果合并成常量表，键冲突且取值不同时整体放弃。 */
  private buildResult(
    requests: readonly ConstantReferenceRequest[],
    cachedValues: Map<string, string>,
    freshValues: Map<string, string>,
  ): Record<string, string> {
    const table = new Map<string, string>();
    const conflicted = new Set<string>();
    const register = (key: string, value: string): void => {
      const existing = table.get(key);
      if (existing === undefined) {
        if (!conflicted.has(key)) table.set(key, value);
        return;
      }
      if (existing !== value) {
        // 同名常量在不同引用下取值不一致：放弃解析，避免拼出错误路由
        table.delete(key);
        conflicted.add(key);
      }
    };

    for (const request of requests) {
      const ref = request.ref.trim().replace(/\s*\.\s*/g, ".");
      const value = cachedValues.get(cacheKeyFor(ref, request)) ?? freshValues.get(cacheKeyFor(ref, request));
      if (value === undefined) continue;
      for (const key of externalKeysForRef(ref, request.aliases, request.packageName)) {
        register(key, value);
      }
    }

    const result: Record<string, string> = {};
    for (const [key, value] of table) result[key] = value;
    return result;
  }

  /** 按候选类顺序解析单个引用，命中即返回。 */
  private async resolveRequest(targets: readonly ClassFieldTarget[]): Promise<string | undefined> {
    for (const target of targets) {
      const hits = this.rankHits(this.classIndex.get(target.internalClassName) ?? []);
      let attempts = 0;
      for (const hit of hits) {
        if (attempts >= MAX_JAR_ATTEMPTS) break;
        attempts++;
        const fields = await this.readClassFields(hit.jar, target.internalClassName);
        const value = fields?.get(target.field);
        if (value !== undefined) return value;
      }
    }
    return undefined;
  }

  /** 优先使用 pom 声明的版本，其次按版本号从新到旧。 */
  private rankHits(hits: readonly JarHit[]): JarHit[] {
    const rank = (hit: JarHit): number => {
      if (!hit.artifactId) return 2;
      const preferred = this.preferredVersions.get(hit.artifactId);
      if (preferred === undefined) return 2;
      return preferred === hit.version ? 0 : 1;
    };
    return [...hits].sort((a, b) => {
      const rankDiff = rank(a) - rank(b);
      if (rankDiff !== 0) return rankDiff;
      if (a.version && b.version) {
        const versionDiff = compareVersions(b.version, a.version);
        if (versionDiff !== 0) return versionDiff;
      } else if (a.version || b.version) {
        return a.version ? -1 : 1;
      }
      return b.mtime - a.mtime;
    });
  }

  /** 读取（并缓存）某个 jar 中指定类的字符串常量字段。 */
  private async readClassFields(jar: string, internalName: string): Promise<Map<string, string> | undefined> {
    const cacheKey = `${jar}!${internalName}`;
    const cached = this.classFields.get(cacheKey);
    if (cached) return cached;

    let handle;
    try {
      handle = await fsp.open(jar, "r");
    } catch {
      return undefined;
    }
    try {
      const { size } = await handle.stat();
      const source = fileSource(handle, size);
      // 重新列出条目并读取目标 class，解析常量池中的字符串字段
      const entries = await listZipEntries(source);
      const entry = entries?.get(`${internalName}.class`);
      if (!entry) return undefined;
      const data = await readZipEntryData(source, entry);
      const parsed = data ? parseClassConstants(data) : undefined;
      if (!parsed) return undefined;
      this.classFields.set(cacheKey, parsed.fields);
      return parsed.fields;
    } catch {
      return undefined;
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  /**
   * 保证类索引覆盖本次需要的类：缓存有效时只补扫没查过的类，
   * 并发解析共享同一次扫描，避免重复扫描与读到半成品索引。
   */
  private async ensureClassIndex(requestTargets: readonly (readonly ClassFieldTarget[])[]): Promise<void> {
    const wanted = new Set<string>();
    for (const targets of requestTargets) {
      for (const target of targets) wanted.add(target.internalClassName);
    }
    for (let attempt = 0; attempt < 4; attempt++) {
      const inFlight = this.indexPromise;
      if (inFlight) {
        // 另一次解析正在扫描：等它结束后确认本次需要的类是否已被覆盖
        await inFlight.promise;
        const covered = [...wanted].every(
          (name) => inFlight.wanted.has(name) || this.coveredNames.has(name),
        );
        if (covered) return;
        continue;
      }
      const promise = this.scanClassIndex(requestTargets, wanted);
      this.indexPromise = { promise, wanted };
      try {
        await promise;
      } finally {
        if (this.indexPromise?.promise === promise) this.indexPromise = undefined;
      }
      return;
    }
  }

  /** 实际执行仓库扫描并填充类索引：内存索引 -> 磁盘缓存 -> 全量扫描。 */
  private async scanClassIndex(
    requestTargets: readonly (readonly ClassFieldTarget[])[],
    wanted: ReadonlySet<string>,
  ): Promise<void> {
    const ttl = this.options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    const roots = await discoverJarRepositories(this.options);
    const rootsKey = `${roots.join(path.delimiter)}|${this.options.cacheSalt ?? ""}`;
    const now = Date.now();

    /** 索引仍然有效时只补扫之前没查过的类，沿用已有命中。 */
    const topUp = async (): Promise<void> => {
      const missing = [...wanted].filter((name) => !this.coveredNames.has(name));
      if (!missing.length) return;
      await this.scanRoots(roots, new Set(missing), (index) =>
        missing.every((name) => this.hasHit(index, name)),
      );
      await this.savePersistedIndex();
    };

    const inMemoryValid =
      this.scannedAt > 0 && this.rootsKey === rootsKey && now - this.scannedAt < ttl;
    if (inMemoryValid) {
      // 上次扫描超时（仓库过大）时至少隔 30 秒再整体重试，避免每次解析都重新扫描
      if (this.scanCompleted || now - this.scannedAt < INCOMPLETE_SCAN_RETRY_MS) {
        await topUp();
        return;
      }
    } else if (await this.loadPersistedIndex(rootsKey, now)) {
      // 新会话：复用上次落盘的索引，只补扫缓存里没覆盖的类
      await topUp();
      return;
    }

    this.rootsKey = rootsKey;
    this.scannedAt = now;
    this.scanCompleted = false;
    if (!roots.length) {
      this.classIndex = new Map();
      this.coveredNames = new Set();
      this.scanCompleted = true;
      return;
    }
    await this.scanRoots(
      roots,
      wanted,
      (index) =>
        requestTargets.every((targets) =>
          targets.some((target) => this.hasHit(index, target.internalClassName)),
        ),
      true,
    );
    this.scannedAt = Date.now();
    await this.savePersistedIndex();
  }

  /** 命中判定：有 jar 包含该类，且（声明了 pom 版本时）命中了声明的版本。 */
  private hasHit(index: ReadonlyMap<string, JarHit[]>, internalName: string): boolean {
    const hits = index.get(internalName);
    if (!hits?.length) return false;
    if (!this.preferredVersions.size) return true;
    return hits.some(
      (hit) => hit.artifactId !== undefined && this.preferredVersions.get(hit.artifactId) === hit.version,
    );
  }

  /**
   * 分阶段扫描 jar 的中央目录，只记录包含目标类的 jar：
   * 显式 jar -> pom 声明依赖 -> 包名前缀目录 -> 全量兜底。
   * 命中满足条件后立即停止，只有真的找不到时才付出遍历整个仓库的代价。
   */
  private async scanRoots(
    roots: readonly string[],
    wanted: ReadonlySet<string>,
    satisfied: (index: ReadonlyMap<string, JarHit[]>) => boolean,
    reset = false,
  ): Promise<void> {
    const maxJars = this.options.maxJars ?? DEFAULT_MAX_JARS;
    const budget = this.options.scanBudgetMs ?? DEFAULT_SCAN_BUDGET_MS;
    const deadline = Date.now() + budget;
    // 命中先累积在副本上，扫描结束后一次性替换索引，避免并发解析读到半成品
    const nextIndex = reset ? new Map<string, JarHit[]>() : new Map(this.classIndex);
    const entryNames = new Set([...wanted].map((name) => `${name}.class`));
    const scannedJars = new Set<string>();
    let scanned = 0;
    let timedOut = false;

    /** 预算或 jar 数量用尽时返回 true，并标记本次扫描未完成。 */
    const exhausted = (): boolean => {
      if (Date.now() > deadline || scanned >= maxJars) {
        timedOut = true;
        return true;
      }
      return false;
    };

    /** 并发打开一批 jar 的中央目录，记录包含目标类的 jar。 */
    const scanJars = async (jars: readonly string[]): Promise<void> => {
      const pending = jars.filter((jar) => !scannedJars.has(jar));
      let cursor = 0;
      const concurrency = Math.max(1, Math.min(this.options.concurrency ?? DEFAULT_CONCURRENCY, pending.length));
      const worker = async (): Promise<void> => {
        while (cursor < pending.length) {
          if (exhausted()) return;
          const jar = pending[cursor++];
          scannedJars.add(jar);
          scanned++;
          this.options.onScanJar?.(jar);
          const names = await this.listJarEntryNames(jar, entryNames);
          if (!names) continue;
          const { artifactId, version } = parseJarCoordinates(jar);
          let mtime = 0;
          try {
            // 只有命中时才需要 mtime（同版本排序兜底），避免为每个 jar 额外 stat
            mtime = (await fsp.stat(jar)).mtimeMs;
          } catch {
            // 统计失败不影响命中结果，仅用于同版本排序
          }
          for (const name of names) {
            const internalName = name.slice(0, -".class".length);
            const hits = nextIndex.get(internalName) ?? [];
            hits.push({ jar, artifactId, version, mtime });
            nextIndex.set(internalName, hits);
          }
        }
      };
      if (pending.length) await Promise.all(Array.from({ length: concurrency }, () => worker()));
    };

    /** 逐个目录扫描；命中满足条件或预算用尽时返回 true。 */
    const scanDirectories = async (directories: readonly string[]): Promise<boolean> => {
      for (const directory of directories) {
        if (exhausted()) return true;
        const jars = await collectJarFiles([directory], Math.max(0, maxJars - scanned));
        await scanJars(jars);
        if (satisfied(nextIndex)) return true;
      }
      return false;
    };

    const fileRoots: string[] = [];
    const directoryRoots: string[] = [];
    for (const root of roots) {
      try {
        // 区分单个 jar 与仓库目录，单个 jar 直接打开即可
        const stats = await fsp.stat(root);
        (stats.isFile() ? fileRoots : directoryRoots).push(root);
      } catch {
        // 不存在的根直接忽略
      }
    }

    // 阶段 0：显式配置的单个 jar
    await scanJars(fileRoots);
    let done = satisfied(nextIndex);

    // 阶段 1：pom 声明依赖的精确 jar 路径（Maven 布局）
    if (!done && !timedOut) {
      const declaredFiles: string[] = [];
      for (const root of directoryRoots) declaredFiles.push(...this.declaredJarFiles(root));
      await scanJars(declaredFiles);
      done = satisfied(nextIndex);
    }

    // 阶段 2：pom 声明依赖的目录（兼容 Gradle 布局与未声明版本的依赖）
    if (!done && !timedOut) {
      const declaredDirectories: string[] = [];
      for (const root of directoryRoots) declaredDirectories.push(...this.declaredDirectories(root));
      done = await scanDirectories(declaredDirectories);
    }

    // 阶段 3：按包名前缀（通常是 groupId 根）缩小范围
    if (!done && !timedOut) {
      const prefixDirectories: string[] = [];
      for (const root of directoryRoots) {
        prefixDirectories.push(...this.packagePrefixDirectories(root, wanted));
      }
      done = await scanDirectories(prefixDirectories);
    }

    // 阶段 4：全量兜底（类不在常规 groupId 目录下时才遍历整个仓库）
    if (!done && !timedOut) await scanDirectories(directoryRoots);

    this.classIndex = nextIndex;
    this.coveredNames = reset ? new Set(wanted) : new Set([...this.coveredNames, ...wanted]);
    if (reset) this.scanCompleted = !timedOut;
    else if (timedOut) this.scanCompleted = false;
  }

  /** 打开 jar 并返回其中属于目标集合的条目名。 */
  private async listJarEntryNames(jar: string, wanted: ReadonlySet<string>): Promise<string[] | undefined> {
    let handle;
    try {
      handle = await fsp.open(jar, "r");
    } catch {
      return undefined;
    }
    try {
      const { size } = await handle.stat();
      const entries = await listZipEntries(fileSource(handle, size));
      if (!entries) return undefined;
      const names: string[] = [];
      for (const name of wanted) {
        if (entries.has(name)) names.push(name);
      }
      return names.length ? names : undefined;
    } catch {
      return undefined;
    } finally {
      await handle.close().catch(() => undefined);
    }
  }
}
