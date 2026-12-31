import * as vscode from "vscode";
import type { ExternalConstantsProvider } from "./routeIndex";
import type { ConstantReferenceRequest } from "./routeSearch";
import {
  collectPreferredVersions,
  ExternalConstantResolver,
  parseMavenPom,
  type ParsedMavenPom,
} from "./routeExternalConstants";

/**
 * 扩展宿主侧的外部常量提供者：读取配置、汇总 pom 依赖版本，并复用同一个解析器实例，
 * 让「路由检索」与「路由复制 CodeLens」共享 jar 扫描缓存。
 */

let sharedResolver: ExternalConstantResolver | undefined;
let sharedResolverKey = "";
let preferredVersions: Promise<Map<string, string>> | undefined;

/** 配置或仓库变化后清空缓存，下次解析时重新扫描。 */
export function resetRouteExternalConstants(): void {
  sharedResolver?.invalidate();
  preferredVersions = undefined;
}

/** 读取工作区内 pom.xml 声明的依赖版本，优先选用与项目一致的 jar。 */
async function loadPreferredVersions(): Promise<Map<string, string>> {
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
    // 找不到 pom 时只按版本号挑选 jar
  }
  return collectPreferredVersions(poms);
}

/**
 * 创建外部常量提供者；配置关闭时返回 undefined，路由解析保持原有行为。
 */
export function createRouteExternalConstantsProvider(): ExternalConstantsProvider | undefined {
  // 未信任的工作区不读取工作区之外的 jar 仓库
  if (!vscode.workspace.isTrusted) return undefined;
  const config = vscode.workspace.getConfiguration("starttool.routeSearch.jarConstants");
  if (!config.get<boolean>("enabled", true)) return undefined;
  const rawRepositories = config.get<string[]>("repositories", []);
  const repositories = Array.isArray(rawRepositories)
    ? rawRepositories.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    : [];
  const key = JSON.stringify(repositories);

  return {
    resolve: async (requests: readonly ConstantReferenceRequest[]): Promise<Record<string, string>> => {
      if (!requests.length) return {};
      if (!sharedResolver || sharedResolverKey !== key) {
        // 仓库配置变化时重建解析器，避免沿用旧仓库的扫描结果
        sharedResolver = new ExternalConstantResolver({ repositories });
        sharedResolverKey = key;
        preferredVersions = undefined;
      }
      preferredVersions ??= loadPreferredVersions();
      sharedResolver.setPreferredVersions(await preferredVersions);
      return sharedResolver.resolve(requests);
    },
  };
}
