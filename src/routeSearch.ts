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

/**
 * Resolve a simple string expression (quoted literals, constant names, and `+`
 * concatenation) using a local + optional global constant table.
 */
export function resolveStringExpression(
  expr: string,
  constants: Record<string, string>,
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

function lookupConstant(
  key: string,
  constants: Record<string, string>,
): string | undefined {
  if (Object.prototype.hasOwnProperty.call(constants, key)) {
    return constants[key];
  }
  // Try short member lookup for e.g. com.acme.ApiConst.V1 -> ApiConst.V1
  const segments = key.split(".");
  if (segments.length >= 2) {
    const tail2 = `${segments[segments.length - 2]}.${segments[segments.length - 1]}`;
    if (Object.prototype.hasOwnProperty.call(constants, tail2)) {
      return constants[tail2];
    }
  }
  return undefined;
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
  const constantKeysByPrefix = new Map<string, string[]>();
  for (const [key, candidates] of constantCandidates) {
    const values = new Set(candidates.map((candidate) => candidate.value));
    if (values.size === 1) globalConstants[key] = candidates[0].value;
    else ambiguousConstants.set(key, candidates);
    const segments = key.split(".");
    for (let length = 1; length < segments.length; length++) {
      const prefix = segments.slice(0, length).join(".");
      const keys = constantKeysByPrefix.get(prefix) ?? [];
      keys.push(key);
      constantKeysByPrefix.set(prefix, keys);
    }
  }
  const getConstants = (analysis: FileRouteAnalysis): Record<string, string> => {
    const constants = { ...globalConstants };
    for (const [key, candidates] of ambiguousConstants) {
      const best = closest(analysis.file, candidates);
      if (new Set(best.map((candidate) => candidate.value)).size === 1) constants[key] = best[0].value;
    }
    for (const [alias, qualified] of Object.entries(analysis.constantAliases ?? {})) {
      if (constants[qualified] !== undefined) constants[alias] = constants[qualified];
      for (const key of constantKeysByPrefix.get(qualified) ?? []) {
        if (constants[key] !== undefined) constants[alias + key.slice(qualified.length)] = constants[key];
      }
    }
    return { ...constants, ...analysis.constants };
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
    let constants: Record<string, string> | undefined;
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
    for (const key of parentKeys(edge)) outgoing.set(key, [...(outgoing.get(key) ?? []), edge]);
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

  for (const a of all) {
    const ext = path.extname(a.file).toLowerCase();
    const langGroup =
      ext === ".java" || ext === ".kt"
        ? "jvm"
        : /\.[cm]?[jt]sx?$/.test(ext)
          ? "ts"
          : "other";
    const servicePrefix = findApplicableServicePrefix(a.file, langGroup, servicePrefixes);
    let constants: Record<string, string> | undefined;

    for (const raw of a.routes) {
      // Re-resolve cross-file constants if needed
      let basePath = raw.path;
      if (raw.unresolvedParts?.length) {
        const resolvedParts = raw.unresolvedParts.map(
          (expr) => resolveStringExpression(expr, constants ??= getConstants(a)),
        );
        if (resolvedParts.some((part) => !part.resolved)) continue;
        const joined = joinRoutePaths(...resolvedParts.map((part) => part.value));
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
        });
      }
    }
  }

  result.sort(
    (a, b) =>
      a.fullPath.localeCompare(b.fullPath) ||
      a.method.localeCompare(b.method) ||
      a.file.localeCompare(b.file) ||
      a.line - b.line,
  );
  return result;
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

function findApplicableServicePrefix(
  file: string,
  langGroup: "jvm" | "ts" | "other",
  prefixes: ServicePrefix[],
): string | undefined {
  let best: ServicePrefix | undefined;
  const normFile = file.replace(/\\/g, "/");
  for (const sp of prefixes) {
    if (sp.language !== "any" && sp.language !== langGroup) continue;
    const normDir = sp.dir.replace(/\\/g, "/").replace(/\/+$/, "");
    if (normFile === normDir || normFile.startsWith(normDir + "/")) {
      if (!best || normDir.length > best.dir.replace(/\\/g, "/").length) {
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

function scoreSegmentPair(querySeg: string, routeSegRaw: string): number {
  const routeSeg = routeSegRaw.toLowerCase();
  const kind = classifyRouteSegment(routeSeg);

  if (kind === "literal") {
    if (querySeg === routeSeg) return 100;
    if (routeSeg.startsWith(querySeg)) return 75;
    if (routeSeg.includes(querySeg)) return 55;
    if (isSubsequence(querySeg, routeSeg)) return 35;
    return 0;
  }

  if (kind === "param") {
    // If the user explicitly typed a param placeholder, match cleanly
    if (classifyRouteSegment(querySeg) === "param") {
      return querySeg === routeSeg ? 95 : 85;
    }
    // Check inline prefix/suffix template like "user-{id}"
    if (/\{[^}]+\}|<[^>]+>/.test(routeSeg) && !routeSeg.startsWith("{") && !routeSeg.startsWith("<")) {
      const regexStr =
        "^" +
        routeSeg
          .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
          .replace(/\\\{[^}]+\\\}/g, "[^/]+")
          .replace(/<[^>]+>/g, "[^/]+") +
        "$";
      return new RegExp(regexStr, "i").test(querySeg) ? 90 : 0;
    }
    // Concrete path value like "12345" matches {id} / :id / <int:id>
    return querySeg.length > 0 ? 82 : 0;
  }

  // wildcard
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
 * Supports:
 * - exact full-path match (literal or concrete values matching {id}/:id/<id>)
 * - prefix/suffix/contiguous sub-path match (e.g. "users/123/profile")
 * - wildcard segments (*, **, *path, <path:sub>)
 * - substring & fuzzy subsequence fallback
 */
function scorePathAgainstCandidate(
  parsed: ParsedRouteQuery,
  candidatePath: string,
): number {
  const normQuery = parsed.query.toLowerCase().replace(/\/{2,}/g, "/");
  const normCandidate = candidatePath.toLowerCase();

  // Root path query "/"
  if (parsed.segments.length === 0) {
    if (normCandidate === "/") return 1000;
    return 100;
  }

  // Direct literal exact match (highest priority)
  const cleanQueryPath = normalizeRoutePath(normQuery);
  if (cleanQueryPath === normCandidate) {
    return 1200;
  }

  const routeSegs = normCandidate.split("/").filter(Boolean);
  const querySegs = parsed.segments;

  // 1. Full structural match (same length or ending with wildcard)
  const fullScore = matchFullSegments(querySegs, routeSegs);
  if (fullScore > 0) {
    return 950 + fullScore;
  }

  // 2. Contiguous subsequence of segments (prefix, suffix, or inner slice)
  // e.g. query "users/123/profile" matching "/api/v1/users/{id}/profile"
  // or query "/api/v1/users" matching "/api/v1/users/{id}/profile"
  if (querySegs.length <= routeSegs.length) {
    let bestWindow = 0;
    for (let start = 0; start <= routeSegs.length - querySegs.length; start++) {
      let total = 0;
      let ok = true;
      for (let j = 0; j < querySegs.length; j++) {
        const s = scoreSegmentPair(querySegs[j], routeSegs[start + j]);
        if (s === 0) {
          ok = false;
          break;
        }
        total += s;
      }
      if (ok) {
        const avg = total / querySegs.length;
        // Prefer matches anchored at the start (when query starts with '/') or end
        const startsWithSlash = parsed.query.startsWith("/");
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

  // 3. Ordered non-contiguous segment match (e.g. "api/profile" -> "/api/v1/users/profile")
  {
    let ri = 0;
    let total = 0;
    let matched = 0;
    for (let qi = 0; qi < querySegs.length; qi++) {
      while (ri < routeSegs.length) {
        const s = scoreSegmentPair(querySegs[qi], routeSegs[ri]);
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

function matchFullSegments(querySegs: string[], routeSegs: string[]): number {
  const dp = new Map<string, number>();

  const solve = (qi: number, ri: number): number => {
    if (qi === querySegs.length && ri === routeSegs.length) return 1;
    if (ri === routeSegs.length) return 0;
    const key = `${qi}:${ri}`;
    const cached = dp.get(key);
    if (cached !== undefined) return cached;

    const rSeg = routeSegs[ri];
    const kind = classifyRouteSegment(rSeg);
    let best = 0;
    if (rSeg.endsWith("?") && classifyRouteSegment(rSeg) === "param") {
      const omitted = solve(qi, ri + 1);
      if (omitted > 0) best = omitted + 60;
    }

    if (kind === "wildcard") {
      // Wildcard matches 0 or more query segments
      const zero = solve(qi, ri + 1);
      if (zero > 0) best = Math.max(best, zero + 65);
      if (qi < querySegs.length) {
        const more = solve(qi + 1, ri);
        if (more > 0) best = Math.max(best, more + 70);
      }
    } else if (qi < querySegs.length) {
      const segScore = scoreSegmentPair(querySegs[qi], rSeg);
      if (segScore > 0) {
        const rest = solve(qi + 1, ri + 1);
        if (rest > 0) best = Math.max(best, segScore + rest);
      }
    }

    dp.set(key, best);
    return best;
  };

  const raw = solve(0, 0);
  if (raw <= 0) return 0;
  return raw / Math.max(1, querySegs.length);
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
        score: 100 + methodBonus,
        matchedWithContextPath: false,
      });
      continue;
    }

    let bestScore = 0;
    let matchedWithContextPath = false;

    if (parsed.isPathLike) {
      const baseScore = scorePathAgainstCandidate(parsed, route.path);
      bestScore = baseScore;
      if (route.contextPath && route.fullPath !== route.path) {
        const ctxScore = scorePathAgainstCandidate(parsed, route.fullPath);
        if (ctxScore > bestScore) {
          bestScore = ctxScore;
          matchedWithContextPath = true;
        }
      }
    } else {
      // Multi-token keyword match across path, fullPath, container, handler, file, framework
      const pathLower = route.path.toLowerCase();
      const fullPathLower = route.fullPath.toLowerCase();
      const containerLower = (route.container || "").toLowerCase();
      const handlerLower = (route.handler || "").toLowerCase();
      const fileLower = path.basename(route.file).toLowerCase();
      const fwLower = route.framework.toLowerCase();

      let total = 0;
      let allMatched = true;
      for (const tok of parsed.tokens) {
        let tokScore = 0;
        if (pathLower.includes(tok)) {
          tokScore = Math.max(tokScore, 120);
          // Bonus for matching an entire path segment
          if (pathLower.split("/").some((seg) => seg === tok)) tokScore += 40;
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
        score: bestScore + methodBonus,
        matchedWithContextPath,
      });
    }
  }

  matches.sort(
    (a, b) =>
      b.score - a.score ||
      a.route.fullPath.length - b.route.fullPath.length ||
      a.route.fullPath.localeCompare(b.route.fullPath) ||
      a.route.method.localeCompare(b.route.method),
  );

  return matches;
}
