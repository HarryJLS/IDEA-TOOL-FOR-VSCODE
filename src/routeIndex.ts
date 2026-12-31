import { parseFileRoutes } from "./routeParsers";
import {
  collectConstantReferences,
  ConstantReferenceRequest,
  FileRouteAnalysis,
  resolveWorkspaceRoutes,
  RouteEntry,
} from "./routeSearch";

export const ROUTE_FILE_GLOB = "**/*.{java,kt,go,rs,py,ts,tsx,js,jsx,mts,cts,mjs,cjs,yml,yaml,properties}";
export const ROUTE_EXCLUDED_DIRECTORIES = new Set([".git", ".idea", "node_modules", "vendor", "target", "dist", "build", "out", ".venv", "venv", "__pycache__", ".next", ".nuxt", "coverage"]);
export const ROUTE_EXCLUDE_GLOBS = [...ROUTE_EXCLUDED_DIRECTORIES].map((name) => `**/${name}/**`);

/** 旧版 VS Code 的文件搜索不接受嵌套的大括号分组，合并排除规则前先展开。 */
export function combineRouteExcludes(patterns: readonly string[]): string {
  const flattened = new Set<string>();
  for (const pattern of patterns) {
    const pending = [pattern];
    while (pending.length) {
      const current = pending.pop()!;
      const group = /\{([^{}]*,[^{}]*)\}/.exec(current);
      if (!group) { flattened.add(current); continue; }
      const alternatives = group[1].split(",");
      if (pending.length + alternatives.length + flattened.size > 1024) {
        throw new Error("路由检索的排除规则包含过多分组，请简化 files.exclude / search.exclude。");
      }
      for (const alternative of alternatives) {
        pending.push(current.slice(0, group.index) + alternative + current.slice(group.index + group[0].length));
      }
    }
  }
  return `{${[...flattened].join(",")}}`;
}

export interface RouteFile {
  file: string;
  root: string;
}

export interface RouteScanToken {
  readonly isCancellationRequested: boolean;
}

export interface RouteIndexSource {
  listFiles(limit: number, token: RouteScanToken): Promise<RouteFile[]>;
  /** Omit text when the cached version is still current. */
  readFile(file: string, cachedVersion?: string): Promise<{ version: string; text?: string }>;
}

/** 工作区之外（jar 依赖）的常量提供者，由扩展宿主层按本机仓库实现。 */
export interface ExternalConstantsProvider {
  resolve(requests: readonly ConstantReferenceRequest[]): Promise<Record<string, string>>;
}

export interface RouteIndexResult {
  routes: RouteEntry[];
  fileCount: number;
  skippedCount: number;
  limited: boolean;
}

export class RouteScanCancelled extends Error {}

/**
 * 常量可能定义在另一个 workspace root（例如 share 模块）中：
 * 仅用全工作区常量表升级“仍含未解析常量占位符”的路由，完全解析的路由保持按 root 隔离。
 */
function upgradePartialRoutes(
  routes: readonly RouteEntry[],
  analyses: readonly FileRouteAnalysis[],
  externalConstants?: Readonly<Record<string, string>>,
): RouteEntry[] {
  if (!routes.some((route) => route.partial)) return [...routes];
  const identity = (route: RouteEntry) =>
    `${route.file}|${route.line}|${route.method}|${route.handler ?? ""}`;
  const resolved = new Map<string, RouteEntry[]>();
  for (const route of resolveWorkspaceRoutes(analyses, externalConstants)) {
    if (route.partial) continue;
    const list = resolved.get(identity(route));
    if (list) list.push(route);
    else resolved.set(identity(route), [route]);
  }
  if (!resolved.size) return [...routes];
  return routes.flatMap((route) =>
    route.partial ? resolved.get(identity(route)) ?? [route] : [route],
  );
}

/** No filesystem or VS Code dependencies; builds only when explicitly requested. */
export class RouteIndex {
  private cache = new Map<string, { version: string; root: string; analysis: FileRouteAnalysis }>();
  private rootRoutes = new Map<string, RouteEntry[]>();
  private externalConstants: Record<string, string> = {};
  private lastLimited = false;
  private lastSkippedCount = 0;

  clear(): void {
    this.cache.clear();
    this.rootRoutes.clear();
    this.externalConstants = {};
    this.lastLimited = false;
    this.lastSkippedCount = 0;
  }

  /**
   * 用可选的外部提供者补齐 jar 依赖中的常量；没有未解析引用时不做任何 IO。
   */
  private async resolveExternalConstants(
    analyses: readonly FileRouteAnalysis[],
    external: ExternalConstantsProvider | undefined,
    token: RouteScanToken,
  ): Promise<Record<string, string>> {
    if (!external) return this.externalConstants;
    const requests = collectConstantReferences(analyses);
    if (!requests.length) {
      this.externalConstants = {};
      return this.externalConstants;
    }
    if (token.isCancellationRequested) throw new RouteScanCancelled();
    let resolved: Record<string, string> = {};
    try {
      resolved = (await external.resolve(requests)) ?? {};
    } catch {
      // jar 扫描失败（仓库不可读、磁盘异常等）不应影响工作区内的路由索引
      resolved = {};
    }
    if (token.isCancellationRequested) throw new RouteScanCancelled();
    this.externalConstants = resolved;
    return this.externalConstants;
  }

  invalidate(file: string): void {
    this.cache.delete(file);
  }

  hasFile(file: string): boolean {
    return this.cache.has(file);
  }

  /** Incrementally re-parse only the changed files and re-resolve only their workspace roots. */
  async refreshFiles(
    changes: readonly RouteFile[],
    readFile: RouteIndexSource["readFile"],
    token: RouteScanToken,
    external?: ExternalConstantsProvider,
  ): Promise<RouteIndexResult> {
    const checkCancelled = () => {
      if (token.isCancellationRequested) throw new RouteScanCancelled();
    };
    checkCancelled();
    const affectedRoots = new Set<string>();
    const updates = new Map<string, { version: string; root: string; analysis: FileRouteAnalysis } | null>();
    for (const { file, root } of changes) {
      checkCancelled();
      affectedRoots.add(root);
      try {
        const snapshot = await readFile(file, undefined);
        checkCancelled();
        const analysis = parseFileRoutes(file, snapshot.text ?? "");
        updates.set(file, { version: snapshot.version, root, analysis });
      } catch (error) {
        checkCancelled();
        if (error instanceof RouteScanCancelled) throw error;
        updates.set(file, null);
      }
    }
    checkCancelled();
    for (const [file, entry] of updates) {
      if (entry) this.cache.set(file, entry);
      else this.cache.delete(file);
    }
    const allAnalyses = [...this.cache.values()].map((entry) => entry.analysis);
    // 增量刷新后重新补齐外部常量，新增的引用可能指向 jar 依赖里的常量
    const externalConstants = await this.resolveExternalConstants(allAnalyses, external, token);
    for (const root of affectedRoots) {
      checkCancelled();
      const analyses: FileRouteAnalysis[] = [];
      for (const entry of this.cache.values()) {
        if (entry.root === root) analyses.push(entry.analysis);
      }
      if (analyses.length) this.rootRoutes.set(root, resolveWorkspaceRoutes(analyses, externalConstants));
      else this.rootRoutes.delete(root);
    }
    checkCancelled();
    const routes = upgradePartialRoutes(
      [...this.rootRoutes.values()].flat(),
      allAnalyses,
      externalConstants,
    );
    return {
      routes,
      fileCount: this.cache.size,
      skippedCount: this.lastSkippedCount,
      limited: this.lastLimited,
    };
  }

  async scan(
    source: RouteIndexSource,
    token: RouteScanToken,
    maxFiles = 20000,
    external?: ExternalConstantsProvider,
  ): Promise<RouteIndexResult> {
    const checkCancelled = () => {
      if (token.isCancellationRequested) throw new RouteScanCancelled();
    };
    checkCancelled();
    const listed = await source.listFiles(maxFiles + 1, token);
    checkCancelled();
    const unique = [...new Map(listed.map((item) => [item.file, item])).values()];
    const files = unique.slice(0, maxFiles);
    const nextCache = new Map<string, { version: string; root: string; analysis: FileRouteAnalysis }>();
    let cursor = 0;
    let parsedSinceYield = 0;
    let skippedCount = 0;
    const concurrency = Math.min(32, files.length);
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (cursor < files.length) {
        checkCancelled();
        const { file, root } = files[cursor++];
        const cached = this.cache.get(file);
        try {
          const snapshot = await source.readFile(file, cached?.version);
          checkCancelled();
          let analysis: FileRouteAnalysis;
          if (snapshot.text === undefined && cached?.version === snapshot.version) {
            analysis = cached.analysis;
          } else {
            analysis = parseFileRoutes(file, snapshot.text ?? "");
            if (++parsedSinceYield >= 128) {
              parsedSinceYield = 0;
              await new Promise<void>((resolve) => setImmediate(resolve));
              checkCancelled();
            }
          }
          nextCache.set(file, { version: snapshot.version, root, analysis });
        } catch (error) {
          checkCancelled();
          if (error instanceof RouteScanCancelled) throw error;
          skippedCount++;
        }
      }
    }));
    checkCancelled();
    // Resolve each workspace root independently: constants and mounts cannot leak between projects.
    const groups = new Map<string, FileRouteAnalysis[]>();
    for (const { file, root } of files) {
      const entry = nextCache.get(file);
      if (!entry) continue;
      let group = groups.get(root);
      if (!group) { group = []; groups.set(root, group); }
      group.push(entry.analysis);
    }
    const allAnalyses = [...nextCache.values()].map((entry) => entry.analysis);
    // 工作区内无法解析的常量交给外部提供者（jar 依赖）兜底
    const externalConstants = await this.resolveExternalConstants(allAnalyses, external, token);
    const nextRootRoutes = new Map<string, RouteEntry[]>();
    const routes: RouteEntry[] = [];
    for (const [root, group] of groups) {
      checkCancelled();
      const resolved = resolveWorkspaceRoutes(group, externalConstants);
      nextRootRoutes.set(root, resolved);
      routes.push(...resolved);
    }
    checkCancelled();
    const upgradedRoutes = upgradePartialRoutes(routes, allAnalyses, externalConstants);
    checkCancelled();
    this.cache = nextCache;
    this.rootRoutes = nextRootRoutes;
    this.lastSkippedCount = skippedCount;
    this.lastLimited = unique.length > maxFiles;
    return { routes: upgradedRoutes, fileCount: nextCache.size, skippedCount, limited: this.lastLimited };
  }
}
