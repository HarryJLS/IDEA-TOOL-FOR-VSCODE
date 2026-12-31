/**
 * 路由解析性能基准（开发自测用，不参与打包与测试）。
 *
 * 用法：
 *   npm run bench:routes                                   # 合成数据解析 + 跨文件解析规模
 *   npm run bench:routes -- --project /path/to/java-repo   # 追加真实项目与 jar 常量扫描耗时
 *
 * 关注三个指标：源码解析（CPU）、跨文件解析（CPU）、jar 常量扫描（磁盘 I/O）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseFileRoutes } from "../src/routeParsers";
import {
  collectConstantReferences,
  resolveWorkspaceRoutes,
  type FileRouteAnalysis,
} from "../src/routeSearch";
import {
  collectPreferredDependencies,
  ExternalConstantResolver,
  parseMavenPom,
} from "../src/routeExternalConstants";

const ROUTE_EXT = /\.(?:java|kt|go|rs|py|[cm]?[jt]sx?|ya?ml|properties)$/i;
const SKIPPED_DIRECTORIES = new Set(["target", ".git", "node_modules", "dist", "build", "out"]);

function elapsed(start: number): string {
  return `${(performance.now() - start).toFixed(0)}ms`;
}

function walkFiles(root: string, accept: (name: string) => boolean, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) walkFiles(full, accept, out);
    else if (accept(entry.name)) out.push(full);
  }
  return out;
}

/** 收集项目里的路由相关源文件与配置文件。 */
function walk(root: string): string[] {
  return walkFiles(root, (name) => ROUTE_EXT.test(name));
}

/** 单文件解析耗时是否随体积线性增长（用于排查解析器里的二次复杂度）。 */
function benchParseLinearity(): void {
  console.log("== 单文件解析（按体积） ==");
  for (const methods of [500, 2000, 8000, 20000]) {
    const body: string[] = [];
    for (let i = 0; i < methods; i++) {
      body.push(`  @GetMapping("/m${i}") public String m${i}() { return "x"; }`);
    }
    const text = `package demo;\n@RestController\n@RequestMapping("/api")\npublic class Big {\n${body.join("\n")}\n}\n`;
    parseFileRoutes(`/synthetic/Big${methods}.java`, text); // 预热
    const start = performance.now();
    const analysis = parseFileRoutes(`/synthetic/Big${methods}.java`, text);
    const cost = performance.now() - start;
    console.log(
      `  ${(text.length / 1024).toFixed(0)}KB methods=${methods} routes=${analysis.routes.length} parse=${cost.toFixed(1)}ms (${((cost / text.length) * 1024).toFixed(3)}ms/KB)`,
    );
  }
}

/** 2 万个文件（`starttool.routeSearch.maxFiles` 默认上限）的整体解析耗时。 */
function benchParseManyFiles(): void {
  console.log("== 多文件解析 ==");
  const start = performance.now();
  for (let i = 0; i < 20000; i++) {
    parseFileRoutes(
      `/synthetic/m${i % 200}/C${i}.java`,
      `package demo.m${i % 200};\n@RestController\n@RequestMapping("/api/m${i % 200}")\npublic class C${i} {\n  @GetMapping("/get${i}") public String g${i}() { return ""; }\n  @PostMapping("/post${i}") public String p${i}() { return ""; }\n}\n`,
    );
  }
  console.log(`  20000 files parse=${elapsed(start)}`);
}

/** 跨文件解析是否随文件数线性增长。 */
function benchResolveScale(): void {
  console.log("== 跨文件解析（按文件数） ==");
  for (const count of [500, 2000, 5000]) {
    const analyses: FileRouteAnalysis[] = [];
    for (let i = 0; i < count; i++) {
      const file = `/synthetic/mod${i % 50}/Controller${i}.java`;
      analyses.push(
        parseFileRoutes(
          file,
          `package demo.mod${i % 50};
import com.demo.share.Constants;
@RestController
@RequestMapping(Constants.ServiceMappingPath.SVC_${i % 20})
public class Controller${i} {
  @GetMapping("/get${i}") public String get${i}() { return ""; }
  @PostMapping("/post${i}") public String post${i}() { return ""; }
  @RequestMapping(value = Constants.ServiceMappingPath.SVC_${i % 20} + "/query${i}", method = RequestMethod.GET)
  public String query${i}() { return ""; }
}`,
        ),
      );
    }
    const start = performance.now();
    const routes = resolveWorkspaceRoutes(analyses);
    console.log(`  files=${count} routes=${routes.length} resolve=${elapsed(start)}`);
  }
}

/** 真实项目：源码解析 + 跨文件解析 + 未解析引用收集。 */
function benchProject(project: string): FileRouteAnalysis[] {
  console.log(`== 真实项目 ${project} ==`);
  const files = walk(project);
  const texts = files.map((file) => fs.readFileSync(file, "utf8"));
  let start = performance.now();
  const analyses = files.map((file, index) => parseFileRoutes(file, texts[index]));
  console.log(`  files=${files.length} parse=${elapsed(start)}`);
  start = performance.now();
  const routes = resolveWorkspaceRoutes(analyses);
  console.log(`  routes=${routes.length} partial=${routes.filter((route) => route.partial).length} resolve=${elapsed(start)}`);
  start = performance.now();
  const requests = collectConstantReferences(analyses);
  console.log(`  未解析引用=${requests.length} collect=${elapsed(start)}`);
  return analyses;
}

/**
 * jar 常量扫描：对比「声明依赖优先」与「无 pom 声明的兜底扫描」，并统计实际打开的 jar 数。
 */
async function benchJarScan(project: string, analyses: readonly FileRouteAnalysis[]): Promise<void> {
  const requests = collectConstantReferences(analyses);
  if (!requests.length) {
    console.log("== jar 常量扫描 ==\n  项目内没有未解析常量引用，跳过");
    return;
  }
  const poms = [];
  for (const file of walkFiles(project, (name) => name === "pom.xml")) {
    poms.push(parseMavenPom(fs.readFileSync(file, "utf8")));
  }
  const dependencies = collectPreferredDependencies(poms);
  console.log(`== jar 常量扫描（pom 声明依赖 ${dependencies.length} 个） ==`);

  for (const [label, withDependencies] of [
    ["声明依赖优先", true],
    ["无 pom 声明（兜底）", false],
  ] as const) {
    const opened: string[] = [];
    const resolver = new ExternalConstantResolver({ onScanJar: (jar) => opened.push(jar) });
    if (withDependencies) resolver.setPreferredDependencies(dependencies);
    const start = performance.now();
    const result = await resolver.resolve(requests);
    const cold = performance.now() - start;
    const warmStart = performance.now();
    await resolver.resolve(requests);
    console.log(
      `  ${label}: cold=${cold.toFixed(0)}ms warm=${(performance.now() - warmStart).toFixed(1)}ms 打开 jar=${opened.length} 解析到常量=${Object.keys(result).length}`,
    );
  }

  // 落盘索引：首次扫描后写缓存，模拟重开 VS Code 的新会话
  const cacheDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "route-bench-"));
  try {
    const cacheFile = path.join(cacheDirectory, "route-jar-index.json");
    const writer = new ExternalConstantResolver({ cacheFile });
    writer.setPreferredDependencies(dependencies);
    await writer.resolve(requests);

    const opened: string[] = [];
    const reader = new ExternalConstantResolver({ cacheFile, onScanJar: (jar) => opened.push(jar) });
    reader.setPreferredDependencies(dependencies);
    const start = performance.now();
    const result = await reader.resolve(requests);
    console.log(
      `  落盘索引（新会话）: ${(performance.now() - start).toFixed(0)}ms 打开 jar=${opened.length} 解析到常量=${Object.keys(result).length}`,
    );
  } finally {
    fs.rmSync(cacheDirectory, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const projectIndex = process.argv.indexOf("--project");
  const project = projectIndex >= 0 ? process.argv[projectIndex + 1] : undefined;
  benchParseLinearity();
  benchParseManyFiles();
  benchResolveScale();
  if (project) {
    const analyses = benchProject(project);
    await benchJarScan(project, analyses);
  } else {
    console.log("（加 --project <项目路径> 可追加真实项目与 jar 扫描耗时）");
  }
}

void main();
