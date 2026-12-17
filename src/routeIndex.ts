import { parseFileRoutes } from "./routeParsers";
import { FileRouteAnalysis, resolveWorkspaceRoutes, RouteEntry } from "./routeSearch";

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

export interface RouteIndexResult {
  routes: RouteEntry[];
  fileCount: number;
  skippedCount: number;
  limited: boolean;
}

export class RouteScanCancelled extends Error {}

/** No filesystem or VS Code dependencies; builds only when explicitly requested. */
export class RouteIndex {
  private cache = new Map<string, { version: string; analysis: FileRouteAnalysis }>();

  clear(): void {
    this.cache.clear();
  }

  invalidate(file: string): void {
    this.cache.delete(file);
  }

  async scan(source: RouteIndexSource, token: RouteScanToken, maxFiles = 20000): Promise<RouteIndexResult> {
    const checkCancelled = () => {
      if (token.isCancellationRequested) throw new RouteScanCancelled();
    };
    checkCancelled();
    const listed = await source.listFiles(maxFiles + 1, token);
    checkCancelled();
    const unique = [...new Map(listed.map((item) => [item.file, item])).values()];
    const files = unique.slice(0, maxFiles);
    const nextCache = new Map<string, { version: string; analysis: FileRouteAnalysis }>();
    let cursor = 0;
    let skippedCount = 0;
    await Promise.all(Array.from({ length: Math.min(8, files.length) }, async () => {
      while (cursor < files.length) {
        checkCancelled();
        const { file } = files[cursor++];
        const cached = this.cache.get(file);
        try {
          const snapshot = await source.readFile(file, cached?.version);
          checkCancelled();
          const analysis = snapshot.text === undefined && cached?.version === snapshot.version
            ? cached.analysis
            : parseFileRoutes(file, snapshot.text ?? "");
          nextCache.set(file, { version: snapshot.version, analysis });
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
      const group = groups.get(root) ?? [];
      group.push(entry.analysis);
      groups.set(root, group);
    }
    const routes = [...groups.values()].flatMap(resolveWorkspaceRoutes);
    checkCancelled();
    this.cache = nextCache;
    return { routes, fileCount: nextCache.size, skippedCount, limited: unique.length > maxFiles };
  }
}
