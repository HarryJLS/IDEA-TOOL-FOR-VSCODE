import path from "node:path";

/**
 * Pure route indexing, cross-file prefix resolution, and IDEA-style URL route
 * matching engine. Free of `vscode` imports so every parser and matcher rule can
 * be unit-tested directly with `node:test`.
 */

export type HttpMethod =
  | "GET"
  | "POST"
  | "PUT"
  | "DELETE"
  | "PATCH"
  | "HEAD"
  | "OPTIONS"
  | "ANY";

export type RouteFramework =
  | "Spring"
  | "Feign"
  | "JAX-RS"
  | "Gin/Echo"
  | "Chi"
  | "Gorilla"
  | "net/http"
  | "NestJS"
  | "Express/Koa"
  | "Fastify"
  | "Hono"
  | "FastAPI"
  | "Flask"
  | "Django"
  | "Actix"
  | "Axum"
  | "Rocket";

export interface RouteEntry {
  method: HttpMethod;
  /** Full normalized route path without optional service contextPath. */
  path: string;
  /** Optional service-level prefix such as Spring context-path or NestJS globalPrefix. */
  contextPath?: string;
  /** Full normalized route path including contextPath when applicable. */
  fullPath: string;
  /** Absolute file path on disk. */
  file: string;
  /** 0-based line number where the route is declared. */
  line: number;
  /** Enclosing controller / class / struct name if available. */
  container?: string;
  /** Handler method or function name if available. */
  handler?: string;
  framework: RouteFramework;
  /** True when part of the path is a `{常量名}` placeholder for an unresolved constant. */
  partial?: boolean;
  /** Constant references that could not be resolved (e.g. `Constants.ServiceMappingPath.X`). */
  unresolvedRefs?: string[];
}

export interface RawRoute {
  method: HttpMethod;
  /** Already-joined intra-file path (or fallback when unresolvedParts is set). */
  path: string;
  /** Optional unresolved expression segments for cross-file constant resolution. */
  unresolvedParts?: string[];
  line: number;
  container?: string;
  handler?: string;
  framework: RouteFramework;
  /** Local router variable name for cross-file mount chaining (Express/FastAPI/Flask). */
  ownerVar?: string;
  /** Go function name receiving a router/group parameter (for cross-file group propagation). */
  ownerFunc?: string;
  /** Rust attribute-macro function name (for Actix .service(fn) / Rocket .mount(..., routes![fn])). */
  ownerService?: string;
  /** When true, only emitted with mount prefix if mounted; otherwise also emitted as-is. */
  preferMounted?: boolean;
  /** Constructor prefix that Flask registration may replace. */
  localPrefix?: string;
}

export interface RouteMount {
  kind: "ts-import" | "py-import" | "django-include" | "go-call" | "rust-service";
  /** Prefix added at the mount site (including any intra-file prefix on the caller). */
  prefix: string;
  /** Caller's own local router variable (allows multi-hop cross-file mounts). */
  ownerVar?: string;
  /** Caller's own Go function receiving a router param (allows multi-hop Go mounts). */
  ownerFunc?: string;
  /** Enclosing Rust router factory function, for nested router propagation. */
  ownerService?: string;
  /** Target module specifier (relative path or dotted Python/Go package name). */
  targetModule?: string;
  /** Target exported symbol, function name, or Rust service name. */
  targetSymbol?: string;
  /** Prefix expressions to retry once constants from other files are known. */
  unresolvedPrefixParts?: string[];
  overrideTargetPrefix?: boolean;
  ownerPrefix?: string;
}

export interface ServicePrefix {
  /** Directory (e.g. module root or workspace root) where this prefix applies. */
  dir: string;
  prefix: string;
  language: "jvm" | "ts" | "any";
}

export interface ClassPrefixInfo {
  className: string;
  qualifiedName?: string;
  superClass?: string;
  prefixes: string[];
  /** Optional raw expressions for cross-file constant resolution. */
  rawPrefixExprs?: string[];
}

export interface FileRouteAnalysis {
  file: string;
  routes: RawRoute[];
  constants: Record<string, string>;
  mounts: RouteMount[];
  servicePrefix?: ServicePrefix;
  classPrefixes?: ClassPrefixInfo[];
  /** Imported JVM class or static-member aliases, used to disambiguate constants and inheritance. */
  constantAliases?: Record<string, string>;
  exportAliases?: Record<string, string>;
  /** JVM 源文件声明的包名，用于定位同包内未导入的常量类。 */
  packageName?: string;
}

export interface ParsedRouteQuery {
  raw: string;
  method?: HttpMethod;
  /** Cleaned path or search text after stripping HTTP method, scheme/host, query and hash. */
  query: string;
  /** True when the user input looks like a URL or route path (contains '/'). */
  isPathLike: boolean;
  /** Lowercased non-empty path segments if isPathLike. */
  segments: string[];
  /** Whitespace-separated lowercase tokens for keyword matching. */
  tokens: string[];
}

export interface RouteMatch {
  route: RouteEntry;
  score: number;
  /** True when the best match used the contextPath-prefixed fullPath. */
  matchedWithContextPath: boolean;
}

const HTTP_METHODS = new Set<string>([
  "GET",
  "POST",
  "PUT",
  "DELETE",
  "PATCH",
  "HEAD",
  "OPTIONS",
]);

/** Normalize a single route path into canonical "/a/b" form. */
export function normalizeRoutePath(raw: string): string {
  let cleaned = raw.trim();
  if (!cleaned) return "/";
  // Route templates may contain '?' (optional parameters or regex constraints).
  // Query strings are removed by parseRouteQuery, not from declarations.
  cleaned = cleaned.replace(/\/{2,}/g, "/");
  if (!cleaned.startsWith("/")) cleaned = "/" + cleaned;
  if (cleaned.length > 1 && cleaned.endsWith("/")) {
    cleaned = cleaned.replace(/\/+$/, "");
    if (!cleaned) cleaned = "/";
  }
  return cleaned;
}

/** Join multiple route fragments cleanly into a single normalized path. */
export function joinRoutePaths(...parts: Array<string | undefined>): string {
  const nonEmpty: string[] = [];
  for (const part of parts) {
    if (!part) continue;
    const trimmed = part.trim();
    if (!trimmed || trimmed === "/") continue;
    nonEmpty.push(trimmed.replace(/^\/+|\/+$/g, ""));
  }
  if (!nonEmpty.length) return "/";
  return normalizeRoutePath("/" + nonEmpty.join("/"));
}

export type ConstantLookup = Record<string, string> | ((key: string) => string | undefined);

/**
 * Resolve a simple string expression (quoted literals, constant names, and `+`
 * concatenation) using a local + optional global constant table.
 */
export function resolveStringExpression(
  expr: string,
  constants: ConstantLookup,
): { value: string; resolved: boolean } {
  const trimmed = expr.trim();
  if (!trimmed) return { value: "", resolved: true };

  // Handle JS template literals: `${PREFIX}/users`
  if (trimmed.startsWith("`") && trimmed.endsWith("`")) {
    const inner = trimmed.slice(1, -1);
    let allResolved = true;
    const replaced = inner.replace(/\$\{([^}]+)\}/g, (_m, name: string) => {
      const key = name.trim();
      const val = lookupConstant(key, constants);
      if (val !== undefined) return val;
      allResolved = false;
      return `{${key}}`;
    });
    return { value: replaced, resolved: allResolved };
  }

  // Handle Python f-strings: f"{PREFIX}/users" or f'{PREFIX}/users'
  const fstrMatch = /^[fF](["'])([\s\S]*)\1$/.exec(trimmed);
  if (fstrMatch) {
    let allResolved = true;
    const replaced = fstrMatch[2].replace(/\{([^}]+)\}/g, (_m, name: string) => {
      const key = name.trim();
      const val = lookupConstant(key, constants);
      if (val !== undefined) return val;
      allResolved = false;
      return `{${key}}`;
    });
    return { value: replaced, resolved: allResolved };
  }

  // Split by `+` outside quotes
  const parts = splitTopLevelPlus(trimmed);
  let out = "";
  let allResolved = true;
  for (const rawPart of parts) {
    const p = rawPart.trim();
    if (!p) continue;
    const lit = unquoteStringLiteral(p);
    if (lit !== undefined) {
      out += lit;
      continue;
    }
    const constVal = lookupConstant(p, constants);
    if (constVal !== undefined) {
      out += constVal;
      continue;
    }
    allResolved = false;
  }
  return { value: out, resolved: allResolved };
}

/** 去掉限定名中点号两侧的空白，保证 `A . B` 与 `A.B` 等价。 */
function normalizeConstantKey(key: string): string {
  return key.trim().replace(/\s*\.\s*/g, ".");
}

/**
 * 逐级更短的后缀：`a.b.c.d` -> `b.c.d` -> `c.d`（长的在前）。
 * 至少保留「类名.常量名」两段，避免把 `External.PREFIX` 错配到别的类里的同名 `PREFIX`。
 */
export function dotSuffixes(key: string): string[] {
  const suffixes: string[] = [];
  for (let i = key.indexOf("."); i > 0; i = key.indexOf(".", i + 1)) {
    const suffix = key.slice(i + 1);
    if (suffix.includes(".")) suffixes.push(suffix);
  }
  return suffixes;
}

function lookupConstant(
  key: string,
  constants: ConstantLookup,
): string | undefined {
  const normalized = normalizeConstantKey(key);
  const get = (name: string): string | undefined =>
    typeof constants === "function"
      ? constants(name)
      : Object.prototype.hasOwnProperty.call(constants, name)
        ? constants[name]
        : undefined;
  const direct = get(normalized);
  if (direct !== undefined) return direct;
  // 常量常以嵌套类限定名引用（Constants.ServiceMappingPath.X），逐级回退到更短后缀
  for (const suffix of dotSuffixes(normalized)) {
    const value = get(suffix);
    if (value !== undefined) return value;
  }
  return undefined;
}

/** 标识符链（常量引用），例如 `Constants.ServiceMappingPath.SALE_ACTIVITY_CONFIG_SERVICE`。 */
const CONSTANT_REFERENCE_RE = /^[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*$/;

/** 工作区内无法解析、需要到 jar 依赖里查找的常量引用。 */
export interface ConstantReferenceRequest {
  /** 原始引用，例如 `Constants.ServiceMappingPath.SALE_ACTIVITY_CONFIG_SERVICE`。 */
  ref: string;
  /** 引用所在文件的导入别名（简单名 -> 全限定名）。 */
  aliases?: Record<string, string>;
  /** 引用所在文件的包名。 */
  packageName?: string;
}

/**
 * 提取路径表达式中的常量引用（标识符链），跳过字符串字面量与动态片段。
 * 用于判断哪些引用需要到工作区之外（jar 依赖）继续解析。
 */
export function extractExpressionConstantReferences(expr: string): string[] {
  const trimmed = expr.trim();
  if (!trimmed) return [];
  const refs: string[] = [];
  const push = (raw: string): void => {
    const token = normalizeConstantKey(raw);
    if (!token || !CONSTANT_REFERENCE_RE.test(token)) return;
    if (!refs.includes(token)) refs.push(token);
  };

  const template = /^`([\s\S]*)`$/.exec(trimmed);
  const fstring = /^[fF](["'])([\s\S]*)\1$/.exec(trimmed);
  if (template || fstring) {
    const body = template ? template[1] : fstring![2];
    const re = template ? /\$\{([^}]+)\}/g : /\{([^}]+)\}/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(body)) !== null) push(match[1]);
    return refs;
  }

  for (const rawPart of splitTopLevelPlus(trimmed)) {
    const part = rawPart.trim();
    if (!part) continue;
    // 字符串字面量已经是不需要解析的常量片段
    if (unquoteStringLiteral(part) !== undefined) continue;
    push(part);
  }
  return refs;
}

/** 汇总所有文件中尚未解析的常量引用（路由路径、类前缀、挂载前缀）。 */
export function collectConstantReferences(
  analyses: Iterable<FileRouteAnalysis>,
): ConstantReferenceRequest[] {
  const byRef = new Map<string, ConstantReferenceRequest>();
  const add = (expr: string | undefined, analysis: FileRouteAnalysis): void => {
    if (!expr) return;
    for (const ref of extractExpressionConstantReferences(expr)) {
      if (byRef.has(ref)) continue;
      byRef.set(ref, {
        ref,
        aliases: analysis.constantAliases ?? {},
        packageName: analysis.packageName,
      });
    }
  };
  for (const analysis of analyses) {
    for (const raw of analysis.routes) {
      for (const expr of raw.unresolvedParts ?? []) add(expr, analysis);
    }
    for (const info of analysis.classPrefixes ?? []) {
      for (const expr of info.rawPrefixExprs ?? []) add(expr, analysis);
    }
    for (const mount of analysis.mounts) {
      for (const expr of mount.unresolvedPrefixParts ?? []) add(expr, analysis);
    }
  }
  return [...byRef.values()];
}

export interface DetailedStringExpression {
  /** 拼接结果；无法解析的常量引用保留为 `{常量名}` 占位符。 */
  value: string;
  /** 所有片段都解析成功时为 true。 */
  resolved: boolean;
  /** 无法解析的常量引用（按出现顺序去重）。 */
  unresolvedTokens: string[];
  /** 含有函数调用等无法用占位符表达的动态表达式，此时不应生成路由。 */
  dynamic: boolean;
}

/**
 * 与 resolveStringExpression 解析规则一致，但保留未解析常量引用的占位符：
 * 常量定义在工作区之外（如 jar 依赖里的 Constants）时，仍能生成可检索、可复制的部分路由。
 */
export function resolveStringExpressionDetailed(
  expr: string,
  constants: ConstantLookup,
): DetailedStringExpression {
  const trimmed = expr.trim();
  if (!trimmed) {
    return { value: "", resolved: true, unresolvedTokens: [], dynamic: false };
  }

  const unresolvedTokens: string[] = [];
  let allResolved = true;
  let dynamic = false;

  // 未解析的常量引用保留为 {常量名}：检索时按路径变量匹配，复制时提示需要替换的缺口
  const renderReference = (raw: string): string => {
    const token = normalizeConstantKey(raw);
    if (token && !unresolvedTokens.includes(token)) unresolvedTokens.push(token);
    allResolved = false;
    return `{${token.slice(token.lastIndexOf(".") + 1)}}`;
  };

  const appendPart = (part: string, out: string[]): void => {
    const p = part.trim();
    if (!p) return;
    const lit = unquoteStringLiteral(p);
    if (lit !== undefined) {
      out.push(lit);
      return;
    }
    const constVal = lookupConstant(p, constants);
    if (constVal !== undefined) {
      out.push(constVal);
      return;
    }
    if (CONSTANT_REFERENCE_RE.test(p)) {
      out.push(renderReference(p));
      return;
    }
    // 函数调用、三元表达式等动态片段无法用占位符表达，调用方应丢弃整条路由
    dynamic = true;
    allResolved = false;
  };

  const template = /^`([\s\S]*)`$/.exec(trimmed);
  const fstring = /^[fF](["'])([\s\S]*)\1$/.exec(trimmed);
  const interpolation = template
    ? { body: template[1], re: /\$\{([^}]+)\}/g }
    : fstring
      ? { body: fstring[2], re: /\{([^}]+)\}/g }
      : undefined;

  if (interpolation) {
    const out: string[] = [];
    let last = 0;
    let match: RegExpExecArray | null;
    while ((match = interpolation.re.exec(interpolation.body)) !== null) {
      out.push(interpolation.body.slice(last, match.index));
      appendPart(match[1], out);
      last = match.index + match[0].length;
    }
    out.push(interpolation.body.slice(last));
    return { value: out.join(""), resolved: allResolved, unresolvedTokens, dynamic };
  }

  const out: string[] = [];
  for (const rawPart of splitTopLevelPlus(trimmed)) appendPart(rawPart, out);
  return { value: out.join(""), resolved: allResolved, unresolvedTokens, dynamic };
}

export function unquoteStringLiteral(token: string): string | undefined {
  const t = token.trim();
  // Python raw string r"..." / r'...'
  const pyRaw = /^[rRuUbB](["'])([\s\S]*)\1$/.exec(t);
  if (pyRaw) return pyRaw[2];
  // Double-quoted, single-quoted, or Go raw backtick string
  if (
    (t.startsWith('"') && t.endsWith('"') && t.length >= 2) ||
    (t.startsWith("'") && t.endsWith("'") && t.length >= 2) ||
    (t.startsWith("`") && t.endsWith("`") && t.length >= 2 && !t.includes("${"))
  ) {
    const quote = t[0];
    const body = t.slice(1, -1);
    if (quote === "`") return body;
    return body.replace(/\\(["'\\\/nrt])/g, (_m, ch: string) => {
      if (ch === "n") return "\n";
      if (ch === "r") return "\r";
      if (ch === "t") return "\t";
      return ch;
    });
  }
  return undefined;
}

function splitTopLevelPlus(expr: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | null = null;
  let depth = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (quote) {
      current += ch;
      if (ch === "\\" && quote !== "`" && i + 1 < expr.length) {
        current += expr[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      current += ch;
    } else if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
      current += ch;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
      current += ch;
    } else if (ch === "+" && depth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (current) parts.push(current);
  return parts;
}

/**
 * Parse Spring application.yml / application.yaml / application.properties
 * to extract server.servlet.context-path / spring.webflux.base-path.
 */
export function parseSpringContextPath(
  filePath: string,
  text: string,
): ServicePrefix | undefined {
  const base = path.basename(filePath).toLowerCase();
  let prefix: string | undefined;

  if (base.endsWith(".properties")) {
    const lines = text.split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#") || line.startsWith("!")) continue;
      const m =
        /^(?:server\.servlet\.context-path|server\.context-path|spring\.webflux\.base-path)\s*[:=]\s*(.+)$/.exec(
          line,
        );
      if (m) {
        const val = stripInlineCommentAndQuotes(m[1]);
        if (val && val !== "/" && !val.includes("${")) {
          prefix = normalizeRoutePath(val);
          break;
        }
      }
    }
  } else if (base.endsWith(".yml") || base.endsWith(".yaml")) {
    prefix = extractYamlContextPath(text);
  }

  if (!prefix || prefix === "/") return undefined;

  // Scope the context-path to the module root (above src/main/resources if present).
  const norm = filePath.replace(/\\/g, "/");
  const resIdx = norm.lastIndexOf("/src/main/resources/");
  const dir =
    resIdx >= 0
      ? filePath.slice(0, resIdx)
      : path.dirname(filePath);

  return { dir, prefix, language: "jvm" };
}

function stripInlineCommentAndQuotes(raw: string): string {
  let s = raw.trim();
  // Remove trailing comment if outside quotes
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  const hashIdx = s.indexOf(" #");
  if (hashIdx >= 0) s = s.slice(0, hashIdx).trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function extractYamlContextPath(text: string): string | undefined {
  const stack: Array<{ indent: number; key: string }> = [];
  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trim().startsWith("#")) continue;
    if (rawLine.trim() === "---") {
      stack.length = 0;
      continue;
    }
    const indentMatch = /^(\s*)/.exec(rawLine);
    const indent = indentMatch ? indentMatch[1].length : 0;
    const trimmed = rawLine.trim();
    const kv = /^([a-zA-Z0-9_.-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (!kv) continue;

    while (stack.length && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    const key = kv[1];
    const value = stripInlineCommentAndQuotes(kv[2]);
    const fullKey = [...stack.map((s) => s.key), key].join(".");
    if (
      value &&
      (fullKey === "server.servlet.context-path" ||
        fullKey === "server.context-path" ||
        fullKey === "spring.webflux.base-path")
    ) {
      if (value !== "/" && !value.includes("${")) {
        return normalizeRoutePath(value);
      }
    }
    if (!value) {
      stack.push({ indent, key });
    }
  }
  return undefined;
}

/**
 * Resolve all per-file route analyses across a workspace into final RouteEntry
 * records, stitching together:
 *  - cross-file constants (e.g. ApiConstants.V1 + "/users")
 *  - cross-file class inheritance prefixes (Java/Kotlin)
 *  - cross-file router mounts (Express/Koa/Fastify/Hono, FastAPI, Flask, Django, Go, Rust)
 *  - service-level prefixes (Spring context-path, NestJS setGlobalPrefix)
 */
export function resolveWorkspaceRoutes(
  analyses: Iterable<FileRouteAnalysis>,
  externalConstants?: Readonly<Record<string, string>>,
): RouteEntry[] {
  const all = Array.from(analyses);
  const byFile = new Map<string, FileRouteAnalysis>();
  const globalConstants: Record<string, string> = {};
  const constantCandidates = new Map<string, Array<{ file: string; value: string }>>();
  const servicePrefixes: ServicePrefix[] = [];
  const classCandidates = new Map<string, Array<{ file: string; info: ClassPrefixInfo }>>();

  for (const a of all) {
    byFile.set(a.file, a);
    for (const [k, v] of Object.entries(a.constants)) {
      const candidates = constantCandidates.get(k) ?? [];
      candidates.push({ file: a.file, value: v });
      constantCandidates.set(k, candidates);
    }
    if (a.servicePrefix) {
      servicePrefixes.push(a.servicePrefix);
    }
    if (a.classPrefixes) {
      for (const info of a.classPrefixes) {
        for (const name of new Set([info.className, info.qualifiedName].filter((value): value is string => !!value))) {
          const candidates = classCandidates.get(name) ?? [];
          candidates.push({ file: a.file, info });
          classCandidates.set(name, candidates);
        }
      }
    }
  }

  const directoryDistance = (file: string, target: string) => path.relative(path.dirname(file), path.dirname(target)).split(path.sep).filter(Boolean).length;
  const closest = <T extends { file: string }>(file: string, candidates: T[]): T[] => {
    let distance = Infinity;
    let best: T[] = [];
    for (const candidate of candidates) {
      const next = directoryDistance(file, candidate.file);
      if (next < distance) { distance = next; best = [candidate]; }
      else if (next === distance) best.push(candidate);
    }
    return best;
  };
  const ambiguousConstants = new Map<string, Array<{ file: string; value: string }>>();
  for (const [key, candidates] of constantCandidates) {
    let firstValue: string | undefined;
    let uniform = true;
    for (let idx = 0; idx < candidates.length; idx++) {
      if (idx === 0) firstValue = candidates[0].value;
      else if (candidates[idx].value !== firstValue) { uniform = false; break; }
    }
    if (uniform && firstValue !== undefined) globalConstants[key] = firstValue;
    else ambiguousConstants.set(key, candidates);
  }
  const resolveExternal = (key: string): string | undefined => {
    if (!externalConstants) return undefined;
    const normalized = normalizeConstantKey(key);
    for (const candidate of [normalized, ...dotSuffixes(normalized)]) {
      if (Object.prototype.hasOwnProperty.call(externalConstants, candidate)) {
        return externalConstants[candidate];
      }
    }
    return undefined;
  };
  const constantLookupCache = new Map<string, (key: string) => string | undefined>();
  const getConstants = (analysis: FileRouteAnalysis): ((key: string) => string | undefined) => {
    const cached = constantLookupCache.get(analysis.file);
    if (cached) return cached;
    const resolved = new Map<string, string | undefined>();
    const aliases = analysis.constantAliases;
    const resolveBase = (key: string): string | undefined => {
      const normalized = normalizeConstantKey(key);
      // 常量可能以嵌套类限定名引用（Constants.ServiceMappingPath.X），逐级回退到更短后缀
      for (const candidate of [normalized, ...dotSuffixes(normalized)]) {
        if (Object.prototype.hasOwnProperty.call(globalConstants, candidate)) {
          return globalConstants[candidate];
        }
        const candidates = ambiguousConstants.get(candidate);
        if (!candidates) continue;
        const best = closest(analysis.file, candidates);
        if (!best.length) continue;
        const val = best[0].value;
        for (let i = 1; i < best.length; i++) {
          // 同名常量在最近目录内取值冲突：无法安全判定，放弃解析避免拼出错误路由
          if (best[i].value !== val) return undefined;
        }
        return val;
      }
      return undefined;
    };
    const lookup = (key: string): string | undefined => {
      if (resolved.has(key)) return resolved.get(key);
      if (Object.prototype.hasOwnProperty.call(analysis.constants, key)) {
        const local = analysis.constants[key];
        resolved.set(key, local);
        return local;
      }
      let value: string | undefined;
      if (aliases) {
        if (Object.prototype.hasOwnProperty.call(aliases, key)) {
          value = resolveBase(aliases[key]);
        }
        if (value === undefined) {
          for (let dot = key.lastIndexOf("."); dot > 0; dot = key.lastIndexOf(".", dot - 1)) {
            const prefix = key.slice(0, dot);
            if (Object.prototype.hasOwnProperty.call(aliases, prefix)) {
              value = resolveBase(aliases[prefix] + key.slice(dot));
              if (value !== undefined) break;
            }
          }
        }
      }
      if (value === undefined) value = resolveBase(key);
      // 工作区外的常量（jar 依赖）作为最后兜底，不能覆盖工作区内的定义
      if (value === undefined) value = resolveExternal(key);
      resolved.set(key, value);
      return value;
    };
    constantLookupCache.set(analysis.file, lookup);
    return lookup;
  };
  const getClass = (analysis: FileRouteAnalysis, name: string) => {
    const qualified = analysis.constantAliases?.[name] ?? name;
    const best = closest(analysis.file, classCandidates.get(qualified) ?? []);
    return best.length === 1 ? best[0] : undefined;
  };

  // Resolve cross-file constants in class prefixes
  const resolvedClassPrefixes = new Map<string, string[]>();
  const getClassPrefixes = (
    analysis: FileRouteAnalysis,
    name: string,
    visited = new Set<string>(),
  ): string[] => {
    const key = `${analysis.file}::${name}`;
    if (resolvedClassPrefixes.has(key)) {
      return resolvedClassPrefixes.get(key)!;
    }
    if (visited.has(key)) return [];
    visited.add(key);
    const candidate = getClass(analysis, name);
    if (!candidate) return [];
    const { info } = candidate;
    const owner = byFile.get(candidate.file)!;

    let own = info.prefixes;
    if (info.rawPrefixExprs?.length) {
      const rebuilt: string[] = [];
      for (const expr of info.rawPrefixExprs) {
        const res = resolveStringExpression(expr, getConstants(owner));
        if (res.resolved && res.value) rebuilt.push(res.value);
      }
      own = rebuilt;
    }

    if (own.length) {
      resolvedClassPrefixes.set(key, own);
      return own;
    }
    if (info.superClass && !info.rawPrefixExprs?.length) {
      const inherited = getClassPrefixes(owner, info.superClass, visited);
      resolvedClassPrefixes.set(key, inherited);
      return inherited;
    }
    resolvedClassPrefixes.set(key, []);
    return [];
  };

  // Build quick lookups for cross-file mount target resolution
  const tsFileLookup = buildTsFileLookup(all);
  const pyFileLookup = buildPyFileLookup(all);
  const goFuncToFiles = new Map<string, FileRouteAnalysis[]>();
  const rustServiceToFiles = new Map<string, FileRouteAnalysis[]>();

  for (const a of all) {
    const goFuncs = new Set<string>();
    const rustServices = new Set<string>();
    for (const r of a.routes) {
      if (r.ownerFunc) goFuncs.add(r.ownerFunc);
      if (r.ownerService) rustServices.add(r.ownerService);
    }
    for (const m of a.mounts) {
      if (m.ownerFunc) goFuncs.add(m.ownerFunc);
      if (m.ownerService) rustServices.add(m.ownerService);
    }
    for (const fn of goFuncs) {
      const list = goFuncToFiles.get(fn) || [];
      list.push(a);
      goFuncToFiles.set(fn, list);
    }
    for (const svc of rustServices) {
      const list = rustServiceToFiles.get(svc) || [];
      list.push(a);
      rustServiceToFiles.set(svc, list);
    }
  }

  // Propagate mount prefixes into target (file, ownerKey) buckets.
  // Key format: `${file}::${ownerKey}` where ownerKey is var/func/service name or "*".
  const incomingPrefixes = new Map<string, Set<string>>();
  const incomingOverrides = new Map<string, Set<boolean>>();
  const stripPrefix = (value: string, prefix?: string) => {
    const normalized = prefix ? normalizeRoutePath(prefix) : "/";
    return normalized !== "/" && (value === normalized || value.startsWith(normalized + "/"))
      ? value.slice(normalized.length) || "/" : value;
  };
  const addIncoming = (key: string, prefix: string): boolean => {
    const norm = normalizeRoutePath(prefix);
    let set = incomingPrefixes.get(key);
    if (!set) {
      set = new Set();
      incomingPrefixes.set(key, set);
    }
    if (set.has(norm)) return false;
    set.add(norm);
    return true;
  };

  interface MountEdge {
    sourceFile: string;
    mount: RouteMount;
    targetFile: string;
    targetKey: string;
  }

  const edges: MountEdge[] = [];
  for (const a of all) {
    let constants: ConstantLookup | undefined;
    for (const rawMount of a.mounts) {
      const resolvedPrefix = rawMount.unresolvedPrefixParts?.map((expr) => resolveStringExpression(expr, constants ??= getConstants(a)));
      if (resolvedPrefix?.some((part) => !part.resolved)) continue;
      const mount = resolvedPrefix ? {
        ...rawMount,
        prefix: joinRoutePaths(...resolvedPrefix.map((part) => part.value)),
      } : rawMount;
      if (mount.kind === "ts-import" && mount.targetModule) {
        const targetFile = resolveTsImportPath(a.file, mount.targetModule, tsFileLookup);
        if (targetFile) {
          edges.push({
            sourceFile: a.file,
            mount,
            targetFile,
            targetKey: byFile.get(targetFile)?.exportAliases?.[mount.targetSymbol ?? ""] ?? mount.targetSymbol ?? "*",
          });
        }
      } else if (mount.kind === "py-import" && mount.targetModule) {
        const targetFile = resolvePyImportPath(a.file, mount.targetModule, pyFileLookup);
        if (targetFile) {
          edges.push({
            sourceFile: a.file,
            mount,
            targetFile,
            targetKey: mount.targetSymbol || "*",
          });
        }
      } else if (mount.kind === "django-include" && mount.targetModule) {
        const targetFile = resolvePyImportPath(a.file, mount.targetModule, pyFileLookup);
        if (targetFile) {
          edges.push({
            sourceFile: a.file,
            mount,
            targetFile,
            targetKey: "*",
          });
        }
      } else if (mount.kind === "go-call" && mount.targetSymbol) {
        const candidates = goFuncToFiles.get(mount.targetSymbol) || [];
        const matched = selectBestGoTarget(a.file, mount.targetModule, candidates);
        for (const target of matched) {
          edges.push({
            sourceFile: a.file,
            mount,
            targetFile: target.file,
            targetKey: `func:${mount.targetSymbol}`,
          });
        }
      } else if (mount.kind === "rust-service" && mount.targetSymbol) {
        const candidates = rustServiceToFiles.get(mount.targetSymbol) || [];
        for (const target of candidates) {
          edges.push({
            sourceFile: a.file,
            mount,
            targetFile: target.file,
            targetKey: `service:${mount.targetSymbol}`,
          });
        }
      }
    }
  }

  const parentKeys = (edge: MountEdge): string[] => {
    const keys: string[] = [];
    if (edge.mount.ownerVar) keys.push(`${edge.sourceFile}::${edge.mount.ownerVar}`, `${edge.sourceFile}::*`);
    if (edge.mount.ownerFunc) keys.push(`${edge.sourceFile}::func:${edge.mount.ownerFunc}`);
    if (edge.mount.ownerService) keys.push(`${edge.sourceFile}::service:${edge.mount.ownerService}`);
    return keys;
  };
  const targets = new Set(edges.map((edge) => `${edge.targetFile}::${edge.targetKey}`));
  const outgoing = new Map<string, MountEdge[]>();
  for (const edge of edges) {
    for (const key of parentKeys(edge)) {
      let list = outgoing.get(key);
      if (!list) { list = []; outgoing.set(key, list); }
      list.push(edge);
    }
  }
  // Traverse from root mounts only, retaining the ancestry to stop cycles without
  // truncating valid deep chains or emitting an intermediate router as a root.
  const visit = (edge: MountEdge, prefix: string, ancestors: Set<string>): void => {
    const key = `${edge.targetFile}::${edge.targetKey}`;
    if (ancestors.has(key) || (incomingPrefixes.get(key)?.size ?? 0) >= 256) return;
    const overrideKey = `${key}|${normalizeRoutePath(prefix)}`;
    const overrides = incomingOverrides.get(overrideKey) ?? new Set<boolean>();
    const added = addIncoming(key, prefix);
    if (!added && overrides.has(!!edge.mount.overrideTargetPrefix)) return;
    overrides.add(!!edge.mount.overrideTargetPrefix);
    incomingOverrides.set(overrideKey, overrides);
    const nextAncestors = new Set(ancestors).add(key);
    for (const child of outgoing.get(key) ?? []) {
      const childPrefix = edge.mount.overrideTargetPrefix ? stripPrefix(child.mount.prefix, child.mount.ownerPrefix) : child.mount.prefix;
      visit(child, joinRoutePaths(prefix, childPrefix), nextAncestors);
    }
  };
  for (const edge of edges) {
    if (!parentKeys(edge).some((key) => targets.has(key))) visit(edge, edge.mount.prefix, new Set());
  }

  // Emit deduplicated RouteEntry list
  const result: RouteEntry[] = [];
  const seen = new Set<string>();
  const normalizedServicePrefixes = servicePrefixes.map((sp) => ({
    ...sp,
    normDir: sp.dir.replace(/\\/g, "/").replace(/\/+$/, ""),
  }));

  for (const a of all) {
    const ext = path.extname(a.file).toLowerCase();
    const langGroup =
      ext === ".java" || ext === ".kt"
        ? "jvm"
        : /\.[cm]?[jt]sx?$/.test(ext)
          ? "ts"
          : "other";
    const servicePrefix = normalizedServicePrefixes.length
      ? findApplicableServicePrefix(a.file, langGroup, normalizedServicePrefixes)
      : undefined;
    let constants: ConstantLookup | undefined;

    for (const raw of a.routes) {
      // Re-resolve cross-file constants if needed
      let basePath = raw.path;
      let partial = false;
      let unresolvedRefs: string[] | undefined;
      if (raw.unresolvedParts?.length) {
        const resolvedParts = raw.unresolvedParts.map(
          (expr) => resolveStringExpressionDetailed(expr, constants ??= getConstants(a)),
        );
        // 函数调用等动态表达式无法用占位符表达：仍然丢弃，避免生成错误路由
        if (resolvedParts.some((part) => part.dynamic)) continue;
        const joined = joinRoutePaths(...resolvedParts.map((part) => part.value));
        if (resolvedParts.some((part) => !part.resolved)) {
          // 常量在工作区外（如 jar 依赖）时保留占位符路由，保证检索与复制仍可用
          const refs: string[] = [];
          for (const part of resolvedParts) {
            for (const token of part.unresolvedTokens) {
              if (!refs.includes(token)) refs.push(token);
            }
          }
          if (!joined || joined === "/") continue;
          partial = true;
          unresolvedRefs = refs;
        }
        if (joined) basePath = joined;
      }

      // Apply inherited class prefix for Java/Kotlin if subclass had no class-level mapping
      let expandedPaths = [basePath];
      if (raw.container && (ext === ".java" || ext === ".kt")) {
        const info = getClass(a, raw.container)?.info;
        if (info && !info.prefixes.length && !info.rawPrefixExprs?.length && info.superClass) {
          const inherited = getClassPrefixes(a, info.superClass);
          if (inherited.length) {
            expandedPaths = inherited.map((p) => joinRoutePaths(p, basePath));
          }
        }
      }

      // Collect cross-file mount prefixes targeting this route
      const mountPrefixes = new Set<string>();
      const overridesByPrefix = new Map<string, Set<boolean>>();
      const candidateKeys: string[] = [];
      if (raw.ownerVar) {
        candidateKeys.push(`${a.file}::${raw.ownerVar}`);
      }
      if (raw.ownerFunc) {
        candidateKeys.push(`${a.file}::func:${raw.ownerFunc}`);
      }
      if (raw.ownerService) {
        candidateKeys.push(`${a.file}::service:${raw.ownerService}`);
      }
      candidateKeys.push(`${a.file}::*`);

      for (const ck of candidateKeys) {
        const set = incomingPrefixes.get(ck);
        if (set) {
          for (const p of set) {
            mountPrefixes.add(p);
            const options = overridesByPrefix.get(p) ?? new Set<boolean>();
            for (const override of incomingOverrides.get(`${ck}|${p}`) ?? [false]) options.add(override);
            overridesByPrefix.set(p, options);
          }
        }
      }

      const finalPaths: string[] = [];
      if (mountPrefixes.size > 0) {
        for (const mp of mountPrefixes) {
          for (const ep of expandedPaths) {
            for (const override of overridesByPrefix.get(mp) ?? [false]) {
              finalPaths.push(joinRoutePaths(mp, override ? stripPrefix(ep, raw.localPrefix) : ep));
            }
          }
        }
      } else {
        for (const ep of expandedPaths) {
          finalPaths.push(normalizeRoutePath(ep));
        }
      }

      for (const routePath of finalPaths) {
        const ctxPath =
          servicePrefix &&
          servicePrefix !== "/" &&
          !routePath.startsWith(servicePrefix + "/") &&
          routePath !== servicePrefix
            ? servicePrefix
            : undefined;
        const fullPath = ctxPath ? joinRoutePaths(ctxPath, routePath) : routePath;
        const dedupeKey = `${raw.method}|${fullPath}|${a.file}|${raw.line}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        result.push({
          method: raw.method,
          path: routePath,
          contextPath: ctxPath,
          fullPath,
          file: a.file,
          line: raw.line,
          container: raw.container,
          handler: raw.handler,
          framework: raw.framework,
          ...(partial ? { partial: true, unresolvedRefs } : {}),
        });
      }
    }
  }

  result.sort(
    (a, b) =>
      compareAscii(a.fullPath, b.fullPath) ||
      compareAscii(a.method, b.method) ||
      compareAscii(a.file, b.file) ||
      a.line - b.line,
  );
  return result;
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function buildTsFileLookup(all: FileRouteAnalysis[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const a of all) {
    const norm = a.file.replace(/\\/g, "/");
    map.set(norm, a.file);
    const noExt = norm.replace(/\.[cm]?[jt]sx?$/i, "");
    if (noExt !== norm) {
      map.set(noExt, a.file);
      if (noExt.endsWith("/index")) {
        map.set(noExt.slice(0, -"/index".length), a.file);
      }
    }
  }
  return map;
}

function resolveTsImportPath(
  sourceFile: string,
  specifier: string,
  lookup: Map<string, string>,
): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const dir = path.dirname(sourceFile);
  const resolved = path.resolve(dir, specifier).replace(/\\/g, "/");
  return (
    lookup.get(resolved) ||
    lookup.get(resolved.replace(/\.[cm]?[jt]sx?$/i, ""))
  );
}

function buildPyFileLookup(all: FileRouteAnalysis[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const a of all) {
    if (!a.file.endsWith(".py")) continue;
    const norm = a.file.replace(/\\/g, "/");
    map.set(norm, a.file);
    const noExt = norm.replace(/\.py$/i, "");
    map.set(noExt, a.file);
    if (noExt.endsWith("/__init__")) {
      map.set(noExt.slice(0, -"/__init__".length), a.file);
    }
  }
  return map;
}

function resolvePyImportPath(
  sourceFile: string,
  moduleSpec: string,
  lookup: Map<string, string>,
): string | undefined {
  // Handle relative Python imports: .users, ..api.users
  if (moduleSpec.startsWith(".")) {
    const dots = /^(\.+)(.*)$/.exec(moduleSpec);
    if (!dots) return undefined;
    let dir = path.dirname(sourceFile);
    for (let i = 1; i < dots[1].length; i++) {
      dir = path.dirname(dir);
    }
    const rel = dots[2].replace(/\./g, "/");
    const target = (rel ? path.join(dir, rel) : dir).replace(/\\/g, "/");
    return lookup.get(target);
  }

  // Handle dotted module path: e.g. "users.urls" or "app.routers.users"
  const suffix = "/" + moduleSpec.replace(/\./g, "/");
  let best: string | undefined;
  for (const [key, actual] of lookup.entries()) {
    if (key.endsWith(suffix)) {
      if (!best || key.length < best.length) best = actual;
    }
  }
  return best;
}

function selectBestGoTarget(
  sourceFile: string,
  pkgHint: string | undefined,
  candidates: FileRouteAnalysis[],
): FileRouteAnalysis[] {
  if (!candidates.length) return [];
  if (candidates.length === 1) return candidates;
  const sourceDir = path.dirname(sourceFile);
  if (!pkgHint) {
    // Prefer same package directory
    const sameDir = candidates.filter((c) => path.dirname(c.file) === sourceDir);
    if (sameDir.length) return sameDir;
  } else {
    const pkgMatches = candidates.filter(
      (c) => path.basename(path.dirname(c.file)) === pkgHint,
    );
    if (pkgMatches.length) return pkgMatches;
  }
  return candidates;
}

interface NormalizedServicePrefix extends ServicePrefix {
  normDir: string;
}

function findApplicableServicePrefix(
  file: string,
  langGroup: "jvm" | "ts" | "other",
  prefixes: NormalizedServicePrefix[],
): string | undefined {
  let best: NormalizedServicePrefix | undefined;
  const normFile = file.replace(/\\/g, "/");
  for (const sp of prefixes) {
    if (sp.language !== "any" && sp.language !== langGroup) continue;
    const normDir = sp.normDir;
    if (normFile === normDir || normFile.startsWith(normDir + "/")) {
      if (!best || normDir.length > best.normDir.length) {
        best = sp;
      }
    }
  }
  return best?.prefix;
}

/**
 * Parse a user search query into structured components:
 * - optional HTTP method filter ("GET /api/users" or "post users")
 * - cleaned URL path (strips http(s)://host:port, query ?a=b, fragment #x)
 * - path segments & keyword tokens
 */
export function parseRouteQuery(raw: string): ParsedRouteQuery {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      raw,
      query: "",
      isPathLike: false,
      segments: [],
      tokens: [],
    };
  }

  let method: HttpMethod | undefined;
  let rest = trimmed;

  const methodMatch = /^([a-zA-Z]+)(?:\s+(.*))?$/.exec(trimmed);
  if (methodMatch) {
    const upper = methodMatch[1].toUpperCase();
    if (HTTP_METHODS.has(upper)) {
      method = upper as HttpMethod;
      rest = (methodMatch[2] || "").trim();
    }
  }

  // Strip scheme + host + port from full URLs (e.g. https://api.example.com:8080/api/v1/users?x=1)
  if (/^https?:\/\//i.test(rest)) {
    try {
      const parsed = new URL(rest);
      rest = parsed.pathname || "/";
    } catch {
      rest = rest.replace(/^https?:\/\/[^/?#]*/i, "") || "/";
    }
  } else if (/^[a-zA-Z0-9.-]+:\d+\//.test(rest)) {
    // Handle "localhost:8080/api/users" without scheme
    rest = rest.replace(/^[a-zA-Z0-9.-]+:\d+/, "");
  }

  // Strip query string and hash fragment from path-like queries
  if (rest.includes("/")) {
    const qIdx = rest.search(/[?#]/);
    if (qIdx >= 0) rest = rest.slice(0, qIdx);
  }

  const isPathLike = rest.includes("/");
  const segments = isPathLike
    ? rest
        .split("/")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    : [];
  const tokens = rest
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  return {
    raw,
    method,
    query: rest,
    isPathLike,
    segments,
    tokens,
  };
}

/** Check whether a route segment represents a path variable or wildcard. */
export function classifyRouteSegment(
  segment: string,
): "literal" | "param" | "wildcard" {
  const s = segment.trim();
  if (s === "**" || s === "*" || s.startsWith("*") || s.startsWith("{*")) {
    return "wildcard";
  }
  if (
    (s.startsWith("{") && s.endsWith("}")) ||
    (s.startsWith("<") && s.endsWith(">")) ||
    (s.startsWith(":") && s.length > 1)
  ) {
    // Handle Flask/Django <path:...> as wildcard
    if (/^<path:/i.test(s)) return "wildcard";
    return "param";
  }
  // Inline parameter inside a literal segment, e.g. "user-{id}.json"
  if (/\{[^}]+\}|<[^>]+>/.test(s)) return "param";
  return "literal";
}

interface PreparedSegment {
  lower: string;
  kind: "literal" | "param" | "wildcard";
  optionalParam: boolean;
  inlineRe?: RegExp;
}

interface PreparedPath {
  lower: string;
  segments: PreparedSegment[];
  hasDynamicLength: boolean;
}

interface PreparedRoute {
  path: PreparedPath;
  fullPath: PreparedPath;
  pathSegStrings: string[];
  containerLower: string;
  handlerLower: string;
  fileBaseLower: string;
  fwLower: string;
}

const preparedRouteCache = new WeakMap<RouteEntry, PreparedRoute>();

function prepareSegment(raw: string, constantPlaceholders?: Set<string>): PreparedSegment {
  const lower = raw.toLowerCase();
  let kind = classifyRouteSegment(lower);
  // 未解析常量占位符可能对应多级路径前缀（如 /api/v1/xxx/service），按通配段匹配整段 URL
  if (constantPlaceholders?.size && kind === "param" && lower.startsWith("{") && lower.endsWith("}")) {
    if (constantPlaceholders.has(lower.slice(1, -1))) kind = "wildcard";
  }
  const optionalParam = kind === "param" && lower.endsWith("?");
  let inlineRe: RegExp | undefined;
  if (
    kind === "param" &&
    (/\{[^}]+\}|<[^>]+>/.test(lower) && !lower.startsWith("{") && !lower.startsWith("<"))
  ) {
    const regexStr =
      "^" +
      lower
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        .replace(/\\\{[^}]+\\\}/g, "[^/]+")
        .replace(/<[^>]+>/g, "[^/]+") +
      "$";
    inlineRe = new RegExp(regexStr, "i");
  }
  return { lower, kind, optionalParam, inlineRe };
}

function preparePath(rawPath: string, constantPlaceholders?: Set<string>): PreparedPath {
  const lower = rawPath.toLowerCase();
  const parts = lower.split("/").filter(Boolean);
  const segments = parts.map((part) => prepareSegment(part, constantPlaceholders));
  let hasDynamicLength = false;
  for (const seg of segments) {
    if (seg.kind === "wildcard" || seg.optionalParam) {
      hasDynamicLength = true;
      break;
    }
  }
  return { lower, segments, hasDynamicLength };
}

function getPreparedRoute(route: RouteEntry): PreparedRoute {
  let prepared = preparedRouteCache.get(route);
  if (prepared) return prepared;
  // 含未解析常量的路由：把 {常量名} 占位段当成通配段，便于用完整 URL 命中
  const placeholders = route.unresolvedRefs?.length
    ? new Set(route.unresolvedRefs.map((ref) => ref.slice(ref.lastIndexOf(".") + 1).toLowerCase()))
    : undefined;
  const pathPrep = preparePath(route.path, placeholders);
  const fullPathPrep =
    route.fullPath === route.path ? pathPrep : preparePath(route.fullPath, placeholders);
  prepared = {
    path: pathPrep,
    fullPath: fullPathPrep,
    pathSegStrings: pathPrep.lower.split("/"),
    containerLower: (route.container || "").toLowerCase(),
    handlerLower: (route.handler || "").toLowerCase(),
    fileBaseLower: path.basename(route.file).toLowerCase(),
    fwLower: route.framework.toLowerCase(),
  };
  preparedRouteCache.set(route, prepared);
  return prepared;
}

function scorePreparedSegment(
  querySeg: string,
  queryIsParam: boolean,
  routeSeg: PreparedSegment,
): number {
  const kind = routeSeg.kind;
  const lower = routeSeg.lower;

  if (kind === "literal") {
    if (querySeg === lower) return 100;
    if (lower.startsWith(querySeg)) return 75;
    if (lower.includes(querySeg)) return 55;
    if (isSubsequence(querySeg, lower)) return 35;
    return 0;
  }

  if (kind === "param") {
    if (queryIsParam) {
      return querySeg === lower ? 95 : 85;
    }
    if (routeSeg.inlineRe) {
      return routeSeg.inlineRe.test(querySeg) ? 90 : 0;
    }
    return querySeg.length > 0 ? 82 : 0;
  }

  return 70;
}

function isSubsequence(needle: string, haystack: string): boolean {
  if (!needle) return true;
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi++) {
    if (haystack[hi] === needle[ni]) ni++;
  }
  return ni === needle.length;
}

/**
 * Score a path-like query against a single normalized candidate route path.
 */
function scorePathAgainstCandidate(
  parsed: ParsedRouteQuery,
  normQuery: string,
  cleanQueryPath: string,
  queryIsParam: boolean[],
  candidate: PreparedPath,
): number {
  const normCandidate = candidate.lower;

  // Root path query "/"
  if (parsed.segments.length === 0) {
    if (normCandidate === "/") return 1000;
    return 100;
  }

  // Direct literal exact match (highest priority)
  if (cleanQueryPath === normCandidate) {
    return 1200;
  }

  const routeSegs = candidate.segments;
  const querySegs = parsed.segments;

  // 1. Full structural match (same length or ending with wildcard/optional)
  const fullScore = matchFullSegments(querySegs, queryIsParam, routeSegs, candidate.hasDynamicLength);
  if (fullScore > 0) {
    return 950 + fullScore;
  }

  // 2. Contiguous subsequence of segments (prefix, suffix, or inner slice)
  if (querySegs.length <= routeSegs.length) {
    let bestWindow = 0;
    const startsWithSlash = parsed.query.startsWith("/");
    for (let start = 0; start <= routeSegs.length - querySegs.length; start++) {
      let total = 0;
      let ok = true;
      for (let j = 0; j < querySegs.length; j++) {
        const s = scorePreparedSegment(querySegs[j], queryIsParam[j], routeSegs[start + j]);
        if (s === 0) {
          ok = false;
          break;
        }
        total += s;
      }
      if (ok) {
        const avg = total / querySegs.length;
        let bonus = 0;
        if (start === 0) bonus += startsWithSlash ? 90 : 50;
        if (start + querySegs.length === routeSegs.length) bonus += 60;
        const lengthPenalty = (routeSegs.length - querySegs.length) * 8;
        const score = Math.max(1, 600 + avg * 2 + bonus - lengthPenalty);
        if (score > bestWindow) bestWindow = score;
      }
    }
    if (bestWindow > 0) return bestWindow;
  }

  // 3. Ordered non-contiguous segment match
  {
    let ri = 0;
    let total = 0;
    let matched = 0;
    for (let qi = 0; qi < querySegs.length; qi++) {
      while (ri < routeSegs.length) {
        const s = scorePreparedSegment(querySegs[qi], queryIsParam[qi], routeSegs[ri]);
        ri++;
        if (s > 0) {
          total += s;
          matched++;
          break;
        }
      }
    }
    if (matched === querySegs.length) {
      const avg = total / querySegs.length;
      const gapPenalty = (routeSegs.length - querySegs.length) * 10;
      return Math.max(1, 350 + avg * 1.5 - gapPenalty);
    }
  }

  // 4. Plain substring fallback
  if (normCandidate.includes(normQuery)) {
    return 300;
  }

  return 0;
}

function matchFullSegments(
  querySegs: string[],
  queryIsParam: boolean[],
  routeSegs: PreparedSegment[],
  hasDynamicLength: boolean,
): number {
  const qLen = querySegs.length;
  const rLen = routeSegs.length;

  // Fast path: fixed-length route without wildcards or optional segments (zero allocations)
  if (!hasDynamicLength) {
    if (qLen !== rLen) return 0;
    let total = 1;
    for (let i = 0; i < qLen; i++) {
      const s = scorePreparedSegment(querySegs[i], queryIsParam[i], routeSegs[i]);
      if (s === 0) return 0;
      total += s;
    }
    return total / Math.max(1, qLen);
  }

  const cols = rLen + 1;
  const dp = new Float64Array((qLen + 1) * cols).fill(-1);

  const solve = (qi: number, ri: number): number => {
    if (qi === qLen && ri === rLen) return 1;
    if (ri === rLen) return 0;
    const idx = qi * cols + ri;
    const cached = dp[idx];
    if (cached >= 0) return cached;

    const rSeg = routeSegs[ri];
    let best = 0;
    if (rSeg.optionalParam) {
      const omitted = solve(qi, ri + 1);
      if (omitted > 0) best = omitted + 60;
    }

    if (rSeg.kind === "wildcard") {
      // Wildcard matches 0 or more query segments
      const zero = solve(qi, ri + 1);
      if (zero > 0) best = Math.max(best, zero + 65);
      if (qi < qLen) {
        const more = solve(qi + 1, ri);
        if (more > 0) best = Math.max(best, more + 70);
      }
    } else if (qi < qLen) {
      const segScore = scorePreparedSegment(querySegs[qi], queryIsParam[qi], rSeg);
      if (segScore > 0) {
        const rest = solve(qi + 1, ri + 1);
        if (rest > 0) best = Math.max(best, segScore + rest);
      }
    }

    dp[idx] = best;
    return best;
  };

  const raw = solve(0, 0);
  if (raw <= 0) return 0;
  return raw / Math.max(1, qLen);
}

/** 含未解析常量占位符的路由降权，保证完全解析的同名路由排在前面。 */
const PARTIAL_SCORE_FACTOR = 0.8;
function applyPartialPenalty(route: RouteEntry, score: number): number {
  return route.partial ? Math.max(1, Math.round(score * PARTIAL_SCORE_FACTOR)) : score;
}

/**
 * Filter and rank routes against a user query.
 * Supports full URLs, concrete path parameter values, HTTP method prefixes,
 * partial route segments, handler/controller names, and multi-token search.
 */
export function matchRoutes(
  routes: RouteEntry[],
  rawQuery: string,
  methodOverride?: HttpMethod,
): RouteMatch[] {
  const parsed = parseRouteQuery(rawQuery);
  const activeMethod = methodOverride || parsed.method;
  const normQuery = parsed.isPathLike ? parsed.query.toLowerCase().replace(/\/{2,}/g, "/") : "";
  const cleanQueryPath = parsed.isPathLike && parsed.segments.length ? normalizeRoutePath(normQuery) : "";
  const queryIsParam = parsed.isPathLike
    ? parsed.segments.map((seg) => classifyRouteSegment(seg) === "param")
    : [];

  const matches: RouteMatch[] = [];

  for (const route of routes) {
    // Method filter check
    let methodBonus = 0;
    if (activeMethod && activeMethod !== "ANY") {
      if (route.method === activeMethod) {
        methodBonus = 80;
      } else if (route.method === "ANY") {
        methodBonus = 15;
      } else {
        continue;
      }
    }

    // Empty query (or method-only query like "POST")
    if (!parsed.query) {
      matches.push({
        route,
        score: applyPartialPenalty(route, 100) + methodBonus,
        matchedWithContextPath: false,
      });
      continue;
    }

    const prep = getPreparedRoute(route);
    let bestScore = 0;
    let matchedWithContextPath = false;

    if (parsed.isPathLike) {
      const baseScore = scorePathAgainstCandidate(parsed, normQuery, cleanQueryPath, queryIsParam, prep.path);
      bestScore = baseScore;
      if (route.contextPath && route.fullPath !== route.path) {
        const ctxScore = scorePathAgainstCandidate(parsed, normQuery, cleanQueryPath, queryIsParam, prep.fullPath);
        if (ctxScore > bestScore) {
          bestScore = ctxScore;
          matchedWithContextPath = true;
        }
      }
    } else {
      // Multi-token keyword match across path, fullPath, container, handler, file, framework
      const pathLower = prep.path.lower;
      const fullPathLower = prep.fullPath.lower;
      const containerLower = prep.containerLower;
      const handlerLower = prep.handlerLower;
      const fileLower = prep.fileBaseLower;
      const fwLower = prep.fwLower;

      let total = 0;
      let allMatched = true;
      for (const tok of parsed.tokens) {
        let tokScore = 0;
        if (pathLower.includes(tok)) {
          tokScore = Math.max(tokScore, 120);
          // Bonus for matching an entire path segment
          if (prep.pathSegStrings.includes(tok)) tokScore += 40;
        } else if (fullPathLower.includes(tok)) {
          tokScore = Math.max(tokScore, 115);
          matchedWithContextPath = true;
        }
        if (handlerLower.includes(tok)) {
          tokScore = Math.max(tokScore, handlerLower === tok ? 140 : 100);
        }
        if (containerLower.includes(tok)) {
          tokScore = Math.max(tokScore, containerLower === tok ? 130 : 90);
        }
        if (fileLower.includes(tok)) {
          tokScore = Math.max(tokScore, 70);
        }
        if (fwLower.includes(tok)) {
          tokScore = Math.max(tokScore, 50);
        }
        if (tokScore === 0 && isSubsequence(tok, fullPathLower)) {
          tokScore = 40;
        }
        if (tokScore === 0) {
          allMatched = false;
          break;
        }
        total += tokScore;
      }
      if (allMatched) {
        bestScore = total;
      }
    }

    if (bestScore > 0) {
      matches.push({
        route,
        score: applyPartialPenalty(route, bestScore) + methodBonus,
        matchedWithContextPath,
      });
    }
  }

  matches.sort(
    (a, b) =>
      b.score - a.score ||
      a.route.fullPath.length - b.route.fullPath.length ||
      compareAscii(a.route.fullPath, b.route.fullPath) ||
      compareAscii(a.route.method, b.route.method),
  );

  return matches;
}
