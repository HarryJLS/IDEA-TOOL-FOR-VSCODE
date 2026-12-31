import * as vscode from "vscode";
import path from "node:path";
import type { ExternalConstantsProvider } from "./routeIndex";
import type { ConstantReferenceRequest } from "./routeSearch";
import {
  collectPreferredDependencies,
  ExternalConstantResolver,
  parseMavenPom,
  type MavenDependency,
  type ParsedMavenPom,
} from "./routeExternalConstants";

/**
 * 扩展宿主侧的外部常量提供者：读取配置、汇总 pom 依赖版本，并复用同一个解析器实例，
 * 让「路由检索」与「路由复制 CodeLens」共享 jar 扫描缓存。
 */

let sharedResolver: ExternalConstantResolver | undefined;
let sharedResolverKey = "";
let preferredDependencies: Promise<MavenDependency[]> | undefined;
let pomWatcherRegistered = false;

/** 由依赖声明派生缓存盐：pom 里增删依赖或改版本时，jar 索引缓存自动失效。 */
function dependenciesSalt(dependencies: readonly MavenDependency[]): string {
  return dependencies
    .map((dependency) => `${dependency.groupId ?? ""}:${dependency.artifactId}:${dependency.version ?? ""}`)
    .sort()
    .join(";");
}

/** pom.xml 变更后依赖可能不同，重置缓存以便下次解析重新读取声明并重新扫描。 */
function registerPomWatcher(context: vscode.ExtensionContext): void {
  if (pomWatcherRegistered) return;
  pomWatcherRegistered = true;
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (!event.contentChanges.length) return;
      if (!/(^|[\\/])pom\.xml$/.test(event.document.uri.fsPath)) return;
      resetRouteExternalConstants();
    }),
  );
}

/** 配置或仓库变化后清空缓存，下次解析时重新扫描。 */
export function resetRouteExternalConstants(): void {
  sharedResolver?.invalidate();
  preferredDependencies = undefined;
}

/** 读取工作区内 pom.xml 声明的依赖，用于优先直接定位 jar 并挑选与项目一致的版本。 */
async function loadPreferredDependencies(): Promise<MavenDependency[]> {
  const poms: ParsedMavenPom[] = [];
  try {
    const uris = await vscode.workspace.findFiles(
      "**/pom.xml",
      "**/{target,node_modules,.git,build,out,dist}/**",
      200,
    );
    for (const uri of uris) {
      try {
        // 逐个读取 pom：单个文件失败不影响其他模块的版本声明
        const bytes = await vscode.workspace.fs.readFile(uri);
        poms.push(parseMavenPom(Buffer.from(bytes).toString("utf8")));
      } catch {
        // 忽略无法读取的 pom
      }
    }
  } catch {
    // 找不到 pom 时按包名前缀与版本号兜底扫描
  }
  return collectPreferredDependencies(poms);
}

/**
 * 创建外部常量提供者；配置关闭时返回 undefined，路由解析保持原有行为。
 */
export function createRouteExternalConstantsProvider(
  context?: vscode.ExtensionContext,
): ExternalConstantsProvider | undefined {
  // 未信任的工作区不读取工作区之外的 jar 仓库
  if (!vscode.workspace.isTrusted) return undefined;
  const config = vscode.workspace.getConfiguration("starttool.routeSearch.jarConstants");
  if (!config.get<boolean>("enabled", true)) return undefined;
  const rawRepositories = config.get<string[]>("repositories", []);
  const repositories = Array.isArray(rawRepositories)
    ? rawRepositories.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    : [];
  // 索引落盘到扩展全局存储目录，重开 VS Code 不必重新扫描本机仓库
  const cacheFile = context?.globalStorageUri
    ? path.join(context.globalStorageUri.fsPath, "route-jar-index.json")
    : undefined;
  if (context) registerPomWatcher(context);

  return {
    resolve: async (requests: readonly ConstantReferenceRequest[]): Promise<Record<string, string>> => {
      if (!requests.length) return {};
      preferredDependencies ??= loadPreferredDependencies();
      // 传入完整依赖声明（groupId / version），让解析器先定位声明的 jar 再考虑全量扫描
      const dependencies = await preferredDependencies;
      const key = `${JSON.stringify(repositories)}|${dependenciesSalt(dependencies)}`;
      if (!sharedResolver || sharedResolverKey !== key) {
        // 仓库配置或依赖声明变化时重建解析器，避免沿用旧的扫描结果
        sharedResolver = new ExternalConstantResolver({
          repositories,
          cacheFile,
          cacheSalt: dependenciesSalt(dependencies),
        });
        sharedResolverKey = key;
      }
      sharedResolver.setPreferredDependencies(dependencies);
      return sharedResolver.resolve(requests);
    },
  };
}
