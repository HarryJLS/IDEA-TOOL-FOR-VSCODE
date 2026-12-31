import path from "node:path";
import {
  ClassPrefixInfo,
  FileRouteAnalysis,
  HttpMethod,
  joinRoutePaths,
  normalizeRoutePath,
  parseSpringContextPath,
  RawRoute,
  resolveStringExpression,
  RouteFramework,
  RouteMount,
  ServicePrefix,
  unquoteStringLiteral,
} from "./routeSearch";

/**
 * Multi-language single-file route extractor supporting:
 * - Java / Kotlin: Spring MVC / Spring Boot / OpenFeign / JAX-RS
 * - Go: Gin / Echo / Fiber / Hertz / Chi / Gorilla Mux / net/http
 * - TypeScript / JavaScript: NestJS / Express / Koa / Fastify / Hono
 * - Python: FastAPI / Flask / Django
 * - Rust: Actix-web / Axum / Rocket
 * - Spring config: application*.yml / application*.properties context-path
 */

const SPRING_METHOD_ANNOTATIONS: Record<string, HttpMethod> = {
  GetMapping: "GET",
  PostMapping: "POST",
  PutMapping: "PUT",
  DeleteMapping: "DELETE",
  PatchMapping: "PATCH",
  RequestMapping: "ANY",
};

const JAXRS_METHOD_ANNOTATIONS: Record<string, HttpMethod> = {
  GET: "GET",
  POST: "POST",
  PUT: "PUT",
  DELETE: "DELETE",
  PATCH: "PATCH",
  HEAD: "HEAD",
  OPTIONS: "OPTIONS",
};

const NEST_METHOD_DECORATORS: Record<string, HttpMethod> = {
  Get: "GET",
  Post: "POST",
  Put: "PUT",
  Delete: "DELETE",
  Patch: "PATCH",
  Head: "HEAD",
  Options: "OPTIONS",
  All: "ANY",
};

const EXPRESS_METHODS: Record<string, HttpMethod> = {
  get: "GET",
  post: "POST",
  put: "PUT",
  delete: "DELETE",
  del: "DELETE",
  patch: "PATCH",
  head: "HEAD",
  options: "OPTIONS",
  all: "ANY",
};

const GO_METHODS: Record<string, HttpMethod> = {
  GET: "GET",
  POST: "POST",
  PUT: "PUT",
  DELETE: "DELETE",
  PATCH: "PATCH",
  HEAD: "HEAD",
  OPTIONS: "OPTIONS",
  Any: "ANY",
  ANY: "ANY",
  Get: "GET",
  Post: "POST",
  Put: "PUT",
  Delete: "DELETE",
  Patch: "PATCH",
  Head: "HEAD",
  Options: "OPTIONS",
};

export function isRouteConfigFile(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  return (
    /^application(?:-[a-z0-9_.-]+)?\.(?:ya?ml|properties)$/.test(base) ||
    /^bootstrap(?:-[a-z0-9_.-]+)?\.(?:ya?ml|properties)$/.test(base)
  );
}

/**
 * Analyze a single source or config file for route definitions, constants,
 * cross-file mounts, and service prefixes.
 */
export function parseFileRoutes(file: string, text: string): FileRouteAnalysis {
  if (isRouteConfigFile(file)) {
    const servicePrefix = parseSpringContextPath(file, text);
    return {
      file,
      routes: [],
      constants: {},
      mounts: [],
      servicePrefix,
    };
  }

  const ext = path.extname(file).toLowerCase();
  if (ext === ".java" || ext === ".kt") {
    return parseJvmRoutes(file, text, ext === ".kt");
  }
  if (ext === ".go") {
    return parseGoRoutes(file, text);
  }
  if (/\.[cm]?[jt]sx?$/.test(ext)) {
    return parseTsJsRoutes(file, text);
  }
  if (ext === ".py") {
    return parsePythonRoutes(file, text);
  }
  if (ext === ".rs") {
    return parseRustRoutes(file, text);
  }
  return { file, routes: [], constants: {}, mounts: [] };
}

// ---------------------------------------------------------------------------
// Shared lexing / scanning helpers (line-preserving comment stripping)
// ---------------------------------------------------------------------------

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLine(lineStarts: number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(0, hi);
}

function isTripleQuoteAt(text: string, i: number, code: number): boolean {
  return (
    i + 2 < text.length &&
    text.charCodeAt(i) === code &&
    text.charCodeAt(i + 1) === code &&
    text.charCodeAt(i + 2) === code
  );
}

/** Replace comments with spaces while preserving newlines and string literals. */
function stripComments(text: string, style: "c" | "py" | "rust"): string {
  const chunks: string[] = [];
  let segStart = 0;
  let i = 0;
  const n = text.length;

  while (i < n) {
    const ch = text.charCodeAt(i);

    if (style === "py") {
      // Triple-quoted strings (" = 34, ' = 39)
      if ((ch === 34 || ch === 39) && isTripleQuoteAt(text, i, ch)) {
        i += 3;
        while (i < n) {
          if (text.charCodeAt(i) === 92 && i + 1 < n) {
            i += 2;
            continue;
          }
          if (isTripleQuoteAt(text, i, ch)) {
            i += 3;
            break;
          }
          i++;
        }
        continue;
      }
      if (ch === 34 || ch === 39) {
        const quote = ch;
        i++;
        while (i < n && text.charCodeAt(i) !== 10) {
          if (text.charCodeAt(i) === 92 && i + 1 < n) {
            i += 2;
            continue;
          }
          if (text.charCodeAt(i++) === quote) break;
        }
        continue;
      }
      // '#' = 35
      if (ch === 35) {
        if (i > segStart) chunks.push(text.slice(segStart, i));
        const commentStart = i;
        while (i < n && text.charCodeAt(i) !== 10) i++;
        chunks.push(" ".repeat(i - commentStart));
        segStart = i;
        continue;
      }
      i++;
      continue;
    }

    // C-style languages (Java, Kotlin, Go, TS/JS, Rust): " = 34, ' = 39, ` = 96
    if (ch === 34 || ch === 39 || ch === 96) {
      // Rust raw strings r#"..."# and lifetimes 'a
      if (ch === 39 && style === "rust") {
        // Avoid treating Rust lifetime `'a` or `'static` as a multi-line char literal
        if (i + 2 < n && text.charCodeAt(i + 1) !== 92 && text.charCodeAt(i + 2) !== 39) {
          i++;
          continue;
        }
      }
      const quote = ch;
      i++;
      while (i < n) {
        const c = text.charCodeAt(i);
        if (c === 92 && quote !== 96 && i + 1 < n) {
          i += 2;
          continue;
        }
        i++;
        if (c === quote) break;
        if (c === 10 && quote !== 96) break;
      }
      continue;
    }

    // '/' = 47, '*' = 42
    if (ch === 47 && i + 1 < n) {
      const next = text.charCodeAt(i + 1);
      if (next === 47) {
        if (i > segStart) chunks.push(text.slice(segStart, i));
        const commentStart = i;
        while (i < n && text.charCodeAt(i) !== 10) i++;
        chunks.push(" ".repeat(i - commentStart));
        segStart = i;
        continue;
      }
      if (next === 42) {
        if (i > segStart) chunks.push(text.slice(segStart, i));
        let spaceRun = 2;
        i += 2;
        while (i < n) {
          if (text.charCodeAt(i) === 42 && i + 1 < n && text.charCodeAt(i + 1) === 47) {
            spaceRun += 2;
            i += 2;
            break;
          }
          if (text.charCodeAt(i) === 10) {
            if (spaceRun > 0) { chunks.push(" ".repeat(spaceRun)); spaceRun = 0; }
            chunks.push("\n");
          } else {
            spaceRun++;
          }
          i++;
        }
        if (spaceRun > 0) chunks.push(" ".repeat(spaceRun));
        segStart = i;
        continue;
      }
    }
    i++;
  }
  if (segStart === 0) return text;
  if (segStart < n) chunks.push(text.slice(segStart));
  return chunks.join("");
}

function findMatchingDelimiter(
  text: string,
  openIdx: number,
  openChar: string,
  closeChar: string,
  rustLifetimes = false,
): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\" && quote !== "`" && i + 1 < text.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      if (rustLifetimes && ch === "'" && i + 2 < text.length && text[i + 1] !== "\\" && text[i + 2] !== "'") {
        continue;
      }
      quote = ch;
      continue;
    }
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Mark literal contents so regex extractors cannot index sample code inside strings. */
function codeMask(text: string, style: "c" | "py" | "rust" = "c"): Uint8Array {
  const n = text.length;
  const mask = new Uint8Array(n).fill(1);
  for (let i = 0; i < n; i++) {
    const quote = text.charCodeAt(i);
    if (quote !== 34 && quote !== 39 && quote !== 96) continue;
    if (style === "rust" && quote === 39 && text.charCodeAt(i + 1) !== 92 && text.charCodeAt(i + 2) !== 39) continue;
    const start = i;
    const triple = style === "py" && isTripleQuoteAt(text, i, quote);
    if (triple) i += 2;
    while (++i < n) {
      if (text.charCodeAt(i) === 92) { i++; continue; }
      if (triple ? isTripleQuoteAt(text, i, quote) : text.charCodeAt(i) === quote) {
        if (triple) i += 2;
        break;
      }
    }
    mask.fill(0, start, Math.min(i + 1, n));
  }
  return mask;
}

function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (ch === "\\" && quote !== "`" && i + 1 < text.length) {
        cur += text[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      cur += ch;
    } else if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
      cur += ch;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (ch === "," && depth === 0) {
      parts.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function extractArrayOrSingleExprs(expr: string): string[] {
  const t = expr.trim();
  if (!t) return [];
  // Java array: {"/a", "/b"}
  if (t.startsWith("{") && t.endsWith("}")) {
    return splitTopLevelCommas(t.slice(1, -1));
  }
  // JS/Python/Kotlin array literal: ["/a", "/b"]
  if (t.startsWith("[") && t.endsWith("]")) {
    return splitTopLevelCommas(t.slice(1, -1));
  }
  // Kotlin arrayOf(...) / listOf(...)
  const ktArr = /^(?:arrayOf|listOf)\s*\(([\s\S]*)\)$/.exec(t);
  if (ktArr) {
    return splitTopLevelCommas(ktArr[1]);
  }
  return [t];
}

// ---------------------------------------------------------------------------
// 1. Java / Kotlin (Spring MVC, Spring Boot, OpenFeign, JAX-RS)
// ---------------------------------------------------------------------------

interface PendingAnnotation {
  name: string;
  args: string;
  line: number;
}

interface JvmClassFrame {
  name: string;
  superClass?: string;
  braceDepth: number;
  prefixes: string[];
  rawPrefixExprs: string[];
  isFeign: boolean;
}

function parseJvmRoutes(
  file: string,
  text: string,
  isKotlin: boolean,
): FileRouteAnalysis {
  const clean = stripComments(text, "c");
  const lineStarts = buildLineStarts(clean);
  const constants: Record<string, string> = {};
  const routes: RawRoute[] = [];
  const classPrefixes: ClassPrefixInfo[] = [];
  const packageName = /\bpackage\s+([A-Za-z_][\w.]*)/.exec(clean)?.[1];
  const constantAliases: Record<string, string> = {};
  const importRe =
    /^\s*import\s+(static\s+)?([A-Za-z_][\w.]*(?:\.\*)?)(?:\s+as\s+([A-Za-z_]\w*))?\s*;?\s*$/gm;
  let imported: RegExpExecArray | null;
  while ((imported = importRe.exec(clean)) !== null) {
    const target = imported[2];
    if (target.endsWith(".*")) {
      // `import static Foo.*` 导入的是静态成员，别名记为 `*`；普通包通配导入不提供常量别名
      if (imported[1]) constantAliases["*"] = target;
      continue;
    }
    constantAliases[imported[3] ?? target.split(".").pop()!] = target;
  }

  // Pass 1: collect string constants in this file (qualified and unqualified)
  const constRe = isKotlin
    ? /\b(?:const\s+)?val\s+([A-Za-z_]\w*)\s*(?::\s*String\s*)?=\s*([^\n;]+)/g
    : /\b(?:final\s+)?String\s+([A-Za-z_]\w*)\s*=\s*([^;]+);/g;

  // Quick class name lookup for qualifying constants
  const firstClassMatch = /\b(?:class|interface|object)\s+([A-Za-z_]\w*)/.exec(clean);
  const primaryClass = firstClassMatch?.[1];
  // 常量可能声明在嵌套类中（Constants.ServiceMappingPath.X），需要按外层类链生成限定名
  const classSpans = collectJvmClassSpans(clean);
  const qualifyConstantKeys = (offset: number, name: string): string[] => {
    const chain = classSpans
      .filter((span) => span.start < offset && offset < span.end)
      .map((span) => span.name);
    const owners = chain.length ? chain : primaryClass ? [primaryClass] : [];
    const keys = new Set<string>([name]);
    for (let i = owners.length - 1; i >= 0; i--) {
      const qualified = [...owners.slice(i), name].join(".");
      keys.add(qualified);
      if (packageName) keys.add(`${packageName}.${qualified}`);
    }
    return [...keys];
  };

  const pendingConstants: Array<{ name: string; expr: string; offset: number }> = [];
  let cm: RegExpExecArray | null;
  while ((cm = constRe.exec(clean)) !== null) {
    pendingConstants.push({ name: cm[1], expr: cm[2].trim(), offset: cm.index });
  }
  // 常量之间可能互相引用（含后置声明），多轮解析直到不再新增
  for (let pass = 0; pass < 3; pass++) {
    let progressed = false;
    for (const decl of pendingConstants) {
      const resolved = resolveStringExpression(decl.expr, constants);
      if (!resolved.resolved || !resolved.value) continue;
      const keys = qualifyConstantKeys(decl.offset, decl.name);
      if (keys.every((key) => constants[key] === resolved.value)) continue;
      for (const key of keys) constants[key] = resolved.value;
      progressed = true;
    }
    if (!progressed) break;
  }

  // Pass 2: walk declarations with brace depth tracking
  const classStack: JvmClassFrame[] = [];
  let pending: PendingAnnotation[] = [];
  let braceDepth = 0;

  // Scan top-level and class-body tokens
  let i = 0;
  const n = clean.length;
  const annotationY = /@([A-Za-z_][\w.]*)/y;
  const wordY = /[A-Za-z_]\w*/y;
  const classDeclY =
    /(?:class|interface|object|record)\s+([A-Za-z_]\w*)(?:<[^>]*>)?(?:\s*\([^)]*\))?(?:\s+(?:extends|:)\s+([A-Za-z_][\w.]*))?/y;

  while (i < n) {
    const ch = clean[i];

    // Skip string literals
    if (ch === '"' || ch === "'") {
      if (ch === "'" && i + 2 < n && clean[i + 1] !== "\\" && clean[i + 2] !== "'") {
        i++;
        continue;
      }
      const q = ch;
      i++;
      while (i < n) {
        if (clean[i] === "\\" && i + 1 < n) {
          i += 2;
          continue;
        }
        if (clean[i] === q) {
          i++;
          break;
        }
        if (clean[i] === "\n") break;
        i++;
      }
      continue;
    }

    if (ch === "{") {
      braceDepth++;
      i++;
      continue;
    }

    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      while (
        classStack.length &&
        braceDepth <= classStack[classStack.length - 1].braceDepth
      ) {
        classStack.pop();
      }
      pending = [];
      i++;
      continue;
    }

    if (ch === ";") {
      // Statement boundary inside a class (e.g. field declaration) resets pending annotations
      pending = [];
      i++;
      continue;
    }

    // Annotation: @Name or @Name(...)
    if (ch === "@") {
      annotationY.lastIndex = i;
      const nameMatch = annotationY.exec(clean);
      if (nameMatch) {
        const fullName = nameMatch[1];
        const simpleName = fullName.includes(".")
          ? fullName.slice(fullName.lastIndexOf(".") + 1)
          : fullName;
        const line = offsetToLine(lineStarts, i);
        let nextIdx = i + nameMatch[0].length;
        while (nextIdx < n) {
          const ws = clean.charCodeAt(nextIdx);
          if (ws !== 32 && ws !== 9 && ws !== 10 && ws !== 13 && ws !== 12) break;
          nextIdx++;
        }
        let args = "";
        if (clean[nextIdx] === "(") {
          const closeIdx = findMatchingDelimiter(clean, nextIdx, "(", ")");
          if (closeIdx > nextIdx) {
            args = clean.slice(nextIdx + 1, closeIdx);
            nextIdx = closeIdx + 1;
          }
        }
        pending.push({ name: simpleName, args, line });
        i = nextIdx;
        continue;
      }
    }

    // Class / interface / object / record declaration
    const chCode = ch.charCodeAt(0);
    if ((chCode >= 65 && chCode <= 90) || (chCode >= 97 && chCode <= 122) || chCode === 95) {
      wordY.lastIndex = i;
      const wordMatch = wordY.exec(clean);
      if (!wordMatch) {
        i++;
        continue;
      }
      const word = wordMatch[0];

      if (
        word === "class" ||
        word === "interface" ||
        word === "object" ||
        word === "record"
      ) {
        // Ensure it's a declaration, not e.g. `Foo.class`
        const prevChar = i > 0 ? clean[i - 1] : "";
        if (prevChar === ".") {
          i += word.length;
          continue;
        }
        classDeclY.lastIndex = i;
        const declMatch = classDeclY.exec(clean);
        if (declMatch) {
          const className = declMatch[1];
          const superClass = declMatch[2];
          const classInfo = extractJvmClassPrefixes(pending, constants);
          const frame: JvmClassFrame = {
            name: className,
            superClass,
            braceDepth,
            prefixes: classInfo.prefixes,
            rawPrefixExprs: classInfo.rawExprs,
            isFeign: classInfo.isFeign,
          };
          classPrefixes.push({
            className,
            qualifiedName: packageName ? `${packageName}.${className}` : undefined,
            superClass,
            prefixes: classInfo.prefixes,
            rawPrefixExprs: classInfo.hasUnresolved ? classInfo.rawExprs : undefined,
          });

          // Advance to opening '{' of this class
          const braceIdx = clean.indexOf("{", i + declMatch[0].length);
          const semiIdx = clean.indexOf(";", i + declMatch[0].length);
          pending = [];
          if (braceIdx >= 0 && (semiIdx < 0 || braceIdx < semiIdx)) {
            classStack.push(frame);
            braceDepth++;
            i = braceIdx + 1;
            continue;
          }
          i += declMatch[0].length;
          continue;
        }
      }

      // If we have route-related pending annotations inside a class body,
      // look for the method signature right after modifiers/return type.
      const currentClass = classStack[classStack.length - 1];
      if (
        currentClass &&
        braceDepth === currentClass.braceDepth + 1 &&
        hasJvmRouteAnnotation(pending)
      ) {
        const methodMatch = isKotlin
          ? /\bfun\s+(?:<[^>]*>\s*)?([A-Za-z_]\w*)\s*\(/.exec(clean.slice(i, i + 300))
          : /^[\s\S]{0,240}?\b([A-Za-z_]\w*)\s*\(/.exec(clean.slice(i, i + 300));

        if (methodMatch) {
          const candidateName = methodMatch[1];
          if (
            candidateName !== "class" &&
            candidateName !== "interface" &&
            candidateName !== "if" &&
            candidateName !== "for" &&
            candidateName !== "while" &&
            candidateName !== "switch"
          ) {
            emitJvmMethodRoutes(
              pending,
              currentClass,
              candidateName,
              constants,
              routes,
            );
            pending = [];
            const openParen = i + methodMatch.index + methodMatch[0].length - 1;
            const closeParen = findMatchingDelimiter(clean, openParen, "(", ")");
            i = closeParen > openParen ? closeParen + 1 : i + word.length;
            continue;
          }
        }
      }

      i += word.length;
      continue;
    }

    i++;
  }

  return {
    file,
    routes,
    constants,
    mounts: [],
    classPrefixes,
    constantAliases,
    packageName,
  };
}

interface JvmClassSpan {
  name: string;
  /** 类体起始 `{` 的偏移。 */
  start: number;
  /** 类体结束 `}` 的偏移。 */
  end: number;
}

/** 收集类 / 接口 / 对象 / 记录 / 枚举的类体范围，用于生成嵌套类限定名的常量键。 */
function collectJvmClassSpans(clean: string): JvmClassSpan[] {
  const spans: JvmClassSpan[] = [];
  const mask = codeMask(clean);
  const declRe = /\b(?:class|interface|object|record|enum)\s+([A-Za-z_]\w*)/g;
  let match: RegExpExecArray | null;
  while ((match = declRe.exec(clean)) !== null) {
    // 字符串字面量里的示例代码（"class Foo {"）不能当作真实声明
    if (!mask[match.index]) continue;
    const prev = match.index > 0 ? clean[match.index - 1] : "";
    if (prev === ".") continue;
    const bodyStart = clean.indexOf("{", match.index + match[0].length);
    const semiIdx = clean.indexOf(";", match.index + match[0].length);
    // 无类体的声明（如 `class Foo;`）不参与限定名计算
    if (bodyStart < 0 || (semiIdx >= 0 && semiIdx < bodyStart)) continue;
    const bodyEnd = findMatchingDelimiter(clean, bodyStart, "{", "}");
    if (bodyEnd < 0) continue;
    spans.push({ name: match[1], start: bodyStart, end: bodyEnd });
  }
  return spans;
}

function hasJvmRouteAnnotation(pending: PendingAnnotation[]): boolean {
  return pending.some(
    (a) =>
      a.name in SPRING_METHOD_ANNOTATIONS ||
      a.name in JAXRS_METHOD_ANNOTATIONS ||
      a.name === "Path",
  );
}

function extractJvmClassPrefixes(
  pending: PendingAnnotation[],
  constants: Record<string, string>,
): {
  prefixes: string[];
  rawExprs: string[];
  hasUnresolved: boolean;
  isFeign: boolean;
} {
  const prefixes: string[] = [];
  const rawExprs: string[] = [];
  let hasUnresolved = false;
  let isFeign = false;

  for (const ann of pending) {
    if (ann.name === "RequestMapping" || ann.name === "Path") {
      const exprs = extractJvmAnnotationPathExprs(ann.args);
      for (const expr of exprs) {
        rawExprs.push(expr);
        const res = resolveStringExpression(expr, constants);
        if (!res.resolved) hasUnresolved = true;
        if (res.value) prefixes.push(res.value);
      }
    } else if (ann.name === "FeignClient") {
      isFeign = true;
      const exprs = extractJvmNamedArgExprs(ann.args, ["path"]);
      for (const expr of exprs) {
        rawExprs.push(expr);
        const res = resolveStringExpression(expr, constants);
        if (!res.resolved) hasUnresolved = true;
        if (res.value) prefixes.push(res.value);
      }
    }
  }

  return { prefixes, rawExprs, hasUnresolved, isFeign };
}

function extractJvmAnnotationPathExprs(args: string): string[] {
  const trimmed = args.trim();
  if (!trimmed) return [""];

  const parts = splitTopLevelCommas(trimmed);
  for (const part of parts) {
    const kv = /^(value|path)\s*=\s*([\s\S]+)$/.exec(part);
    if (kv) {
      return extractArrayOrSingleExprs(kv[2]);
    }
  }
  // If first argument has no `key =`, it is the default `value`
  if (parts.length && !/^[A-Za-z_]\w*\s*=/.test(parts[0])) {
    return extractArrayOrSingleExprs(parts[0]);
  }
  return [""];
}

function extractJvmNamedArgExprs(args: string, keys: string[]): string[] {
  const parts = splitTopLevelCommas(args.trim());
  for (const part of parts) {
    const kv = /^([A-Za-z_]\w*)\s*=\s*([\s\S]+)$/.exec(part);
    if (kv && keys.includes(kv[1])) {
      return extractArrayOrSingleExprs(kv[2]);
    }
  }
  return [];
}

function extractSpringRequestMethods(args: string): HttpMethod[] {
  const parts = splitTopLevelCommas(args.trim());
  for (const part of parts) {
    const kv = /^method\s*=\s*([\s\S]+)$/.exec(part);
    if (kv) {
      const items = extractArrayOrSingleExprs(kv[1]);
      const methods: HttpMethod[] = [];
      for (const item of items) {
        const m = /(?:RequestMethod\.)?(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\b/.exec(
          item,
        );
        if (m) methods.push(m[1] as HttpMethod);
      }
      if (methods.length) return methods;
    }
  }
  return ["ANY"];
}

function emitJvmMethodRoutes(
  pending: PendingAnnotation[],
  classFrame: JvmClassFrame,
  methodName: string,
  constants: Record<string, string>,
  out: RawRoute[],
): void {
  const classRawExprs = classFrame.rawPrefixExprs.length
    ? classFrame.rawPrefixExprs
    : [""];
  const classPrefixList = classRawExprs.map((expr) => resolveStringExpression(expr, constants).value);

  // Spring annotations
  for (const ann of pending) {
    if (ann.name in SPRING_METHOD_ANNOTATIONS) {
      const defaultMethod = SPRING_METHOD_ANNOTATIONS[ann.name];
      const methods: HttpMethod[] =
        ann.name === "RequestMapping"
          ? extractSpringRequestMethods(ann.args)
          : [defaultMethod];
      const pathExprs = extractJvmAnnotationPathExprs(ann.args);
      const framework: RouteFramework = classFrame.isFeign ? "Feign" : "Spring";

      for (const method of methods) {
        for (let ci = 0; ci < classPrefixList.length; ci++) {
          const cPrefix = classPrefixList[ci];
          const cRaw = classRawExprs[ci] || "";
          for (const mExpr of pathExprs) {
            const mRes = resolveStringExpression(mExpr, constants);
            const cRes = cRaw
              ? resolveStringExpression(cRaw, constants)
              : { value: cPrefix, resolved: true };
            const fullPath = joinRoutePaths(cPrefix, mRes.value);
            const hasUnresolved = !mRes.resolved || !cRes.resolved;
            out.push({
              method,
              path: fullPath,
              unresolvedParts: hasUnresolved ? [cRaw, mExpr] : undefined,
              line: ann.line,
              container: classFrame.name,
              handler: methodName,
              framework,
            });
          }
        }
      }
    }
  }

  // JAX-RS annotations (@Path + @GET/@POST/...)
  const jaxrsMethods: Array<{ method: HttpMethod; line: number }> = [];
  let jaxrsPathAnn: PendingAnnotation | undefined;
  for (const ann of pending) {
    if (ann.name in JAXRS_METHOD_ANNOTATIONS) {
      jaxrsMethods.push({
        method: JAXRS_METHOD_ANNOTATIONS[ann.name],
        line: ann.line,
      });
    } else if (ann.name === "Path") {
      jaxrsPathAnn = ann;
    }
  }
  if (jaxrsMethods.length || jaxrsPathAnn) {
    const methods = jaxrsMethods.length
      ? jaxrsMethods
      : [{ method: "ANY" as HttpMethod, line: jaxrsPathAnn!.line }];
    const pathExprs = jaxrsPathAnn
      ? extractJvmAnnotationPathExprs(jaxrsPathAnn.args)
      : [""];
    for (const { method, line } of methods) {
      for (let ci = 0; ci < classPrefixList.length; ci++) {
        const cPrefix = classPrefixList[ci];
        const cRaw = classRawExprs[ci] || "";
        for (const mExpr of pathExprs) {
          const mRes = resolveStringExpression(mExpr, constants);
          const cRes = cRaw
            ? resolveStringExpression(cRaw, constants)
            : { value: cPrefix, resolved: true };
          const hasUnresolved = !mRes.resolved || !cRes.resolved;
          out.push({
            method,
            path: joinRoutePaths(cPrefix, mRes.value),
            unresolvedParts: hasUnresolved ? [cRaw, mExpr] : undefined,
            line: jaxrsPathAnn ? Math.min(line, jaxrsPathAnn.line) : line,
            container: classFrame.name,
            handler: methodName,
            framework: "JAX-RS",
          });
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 2. Go (Gin, Echo, Fiber, Hertz, Chi, Gorilla Mux, net/http)
// ---------------------------------------------------------------------------

interface GoVarPrefix {
  prefix: string;
  fromFuncParam?: string;
}

interface GoScope {
  braceDepth: number;
  vars: Map<string, GoVarPrefix>;
  funcName?: string;
}

function parseGoRoutes(file: string, text: string): FileRouteAnalysis {
  const clean = stripComments(text, "c");
  const constants: Record<string, string> = {};
  const routes: RawRoute[] = [];
  const mounts: RouteMount[] = [];

  // Collect Go string constants: const foo = "/api" and const ( foo = "/api" )
  const singleConstRe = /\b(?:const|var)\s+([A-Za-z_]\w*)\s*(?:string\s*)?=\s*([^\n]+)/g;
  let cm: RegExpExecArray | null;
  while ((cm = singleConstRe.exec(clean)) !== null) {
    const res = resolveStringExpression(cm[2].trim(), constants);
    if (res.resolved && res.value) constants[cm[1]] = res.value;
  }
  const constBlockRe = /\bconst\s*\(([\s\S]*?)\)/g;
  while ((cm = constBlockRe.exec(clean)) !== null) {
    for (const line of cm[1].split("\n")) {
      const m = /^\s*([A-Za-z_]\w*)\s*(?:string\s*)?=\s*(.+)$/.exec(line);
      if (m) {
        const res = resolveStringExpression(m[2].trim(), constants);
        if (res.resolved && res.value) constants[m[1]] = res.value;
      }
    }
  }

  const scopes: GoScope[] = [{ braceDepth: 0, vars: new Map() }];
  let braceDepth = 0;

  const lookupVar = (name: string): GoVarPrefix | undefined => {
    for (let si = scopes.length - 1; si >= 0; si--) {
      const found = scopes[si].vars.get(name);
      if (found) return found;
    }
    return undefined;
  };

  const currentFuncName = (): string | undefined => {
    for (let si = scopes.length - 1; si >= 0; si--) {
      if (scopes[si].funcName) return scopes[si].funcName;
    }
    return undefined;
  };

  const setVar = (name: string, val: GoVarPrefix): void => {
    scopes[scopes.length - 1].vars.set(name, val);
  };

  const lines = clean.split("\n");
  let offset = 0;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    const trimmed = line.trim();

    // Detect function declaration receiving a router/group parameter
    const funcDecl =
      /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(([^)]*)\)/.exec(trimmed);
    if (funcDecl) {
      const fnName = funcDecl[1];
      const params = splitTopLevelCommas(funcDecl[2]);
      const fnScope: GoScope = {
        braceDepth: braceDepth + 1,
        vars: new Map(),
        funcName: fnName,
      };
      for (const p of params) {
        const pm = /^([A-Za-z_]\w*)\s+([\s\S]+)$/.exec(p.trim());
        if (
          pm &&
          /(?:Router|Group|Engine|Echo|Fiber|App|Mux|Hertz|ServeMux|IRoutes|IRouter)/i.test(
            pm[2],
          )
        ) {
          fnScope.vars.set(pm[1], { prefix: "", fromFuncParam: fnName });
        }
      }
      if (trimmed.includes("{")) {
        scopes.push(fnScope);
      }
    }

    // Detect Chi-style r.Route("/api", func(r chi.Router) {
    const chiRoute =
      /^([A-Za-z_]\w*)\.Route\s*\(\s*([^,]+),\s*func\s*\(\s*([A-Za-z_]\w*)\b/.exec(
        trimmed,
      );
    if (chiRoute) {
      const recv = lookupVar(chiRoute[1]);
      const pRes = resolveStringExpression(chiRoute[2], constants);
      const combined = joinRoutePaths(recv?.prefix, pRes.value);
      const subScope: GoScope = {
        braceDepth: braceDepth + 1,
        vars: new Map([
          [
            chiRoute[3],
            {
              prefix: combined,
              fromFuncParam: recv?.fromFuncParam,
            },
          ],
        ]),
      };
      scopes.push(subScope);
    }

    // Detect group assignment: v1 := r.Group("/api/v1") or sub := r.PathPrefix("/api").Subrouter()
    const groupAssign =
      /^([A-Za-z_]\w*)\s*:?=\s*([A-Za-z_]\w*)((?:\.(?:Group|PathPrefix|Subrouter)\s*\([^)]*\))+)/.exec(
        trimmed,
      );
    if (groupAssign) {
      const lhs = groupAssign[1];
      const recvName = groupAssign[2];
      const chain = groupAssign[3];
      const recv = lookupVar(recvName);
      let curPrefix = recv?.prefix || "";
      const segRe = /\.(?:Group|PathPrefix)\s*\(([^)]*)\)/g;
      let sm: RegExpExecArray | null;
      while ((sm = segRe.exec(chain)) !== null) {
        const args = splitTopLevelCommas(sm[1]);
        if (args.length) {
          const res = resolveStringExpression(args[0], constants);
          if (res.value) curPrefix = joinRoutePaths(curPrefix, res.value);
        }
      }
      setVar(lhs, { prefix: curPrefix, fromFuncParam: recv?.fromFuncParam });
    }

    // Detect route calls (including inline chained .Group(...).GET(...))
    const callRe =
      /\b([A-Za-z_]\w*)((?:\.(?:Group|PathPrefix)\s*\([^)]*\))*)\.(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|Any|ANY|Get|Post|Put|Delete|Patch|Head|Options|Handle|HandleFunc|Add|Method)\s*\(/g;
    let rm: RegExpExecArray | null;
    while ((rm = callRe.exec(line)) !== null) {
      const recvName = rm[1];
      const groupChain = rm[2];
      const callName = rm[3];
      const absOpenParen = offset + rm.index + rm[0].length - 1;
      const absCloseParen = findMatchingDelimiter(clean, absOpenParen, "(", ")");
      if (absCloseParen <= absOpenParen) continue;

      const args = splitTopLevelCommas(clean.slice(absOpenParen + 1, absCloseParen));
      const recv = lookupVar(recvName);
      let prefix = recv?.prefix || "";
      if (groupChain) {
        const segRe = /\.(?:Group|PathPrefix)\s*\(([^)]*)\)/g;
        let sm: RegExpExecArray | null;
        while ((sm = segRe.exec(groupChain)) !== null) {
          const gArgs = splitTopLevelCommas(sm[1]);
          if (gArgs.length) {
            const gRes = resolveStringExpression(gArgs[0], constants);
            if (gRes.value) prefix = joinRoutePaths(prefix, gRes.value);
          }
        }
      }

      const afterCall = clean.slice(absCloseParen + 1, absCloseParen + 120);

      if (callName === "HandleFunc" || callName === "Handle") {
        // Distinguish Gin/Echo r.Handle("GET", "/path", h) from net/http & Gorilla mux HandleFunc("/path", h)
        if (
          callName === "Handle" &&
          args.length >= 2 &&
          isHttpMethodLiteral(args[0])
        ) {
          const method = extractHttpMethodLiteral(args[0]) || "ANY";
          const pRes = resolveStringExpression(args[1], constants);
          if (pRes.value) {
            routes.push({
              method,
              path: joinRoutePaths(prefix, pRes.value),
              line: lineIdx,
              handler: extractGoHandlerName(args[args.length - 1]),
              framework: "Gin/Echo",
              ownerFunc: recv?.fromFuncParam,
            });
          }
        } else if (args.length >= 1) {
          const pRes = resolveStringExpression(args[0], constants);
          if (pRes.value) {
            // Check Go 1.22+ "GET /api/items/{id}" syntax
            const go122 = /^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s+(\/.*)$/.exec(
              pRes.value.trim(),
            );
            // Check Gorilla Mux .Methods("GET", "POST")
            const gorillaMethods = /^\s*\.Methods\s*\(([^)]*)\)/.exec(afterCall);
            if (gorillaMethods) {
              const mList = splitTopLevelCommas(gorillaMethods[1])
                .map(extractHttpMethodLiteral)
                .filter((m): m is HttpMethod => !!m);
              const methods = mList.length ? mList : (["ANY"] as HttpMethod[]);
              for (const m of methods) {
                routes.push({
                  method: m,
                  path: joinRoutePaths(prefix, pRes.value),
                  line: lineIdx,
                  handler: extractGoHandlerName(args[1]),
                  framework: "Gorilla",
                  ownerFunc: recv?.fromFuncParam,
                });
              }
            } else {
              const method: HttpMethod = go122 ? (go122[1] as HttpMethod) : "ANY";
              const rawPath = go122 ? go122[2] : pRes.value;
              routes.push({
                method,
                path: joinRoutePaths(prefix, rawPath),
                line: lineIdx,
                handler: extractGoHandlerName(args[1]),
                framework: "net/http",
                ownerFunc: recv?.fromFuncParam,
              });
            }
          }
        }
      } else if (callName === "Add" || callName === "Method") {
        if (args.length >= 2) {
          const method = extractHttpMethodLiteral(args[0]) || "ANY";
          const pRes = resolveStringExpression(args[1], constants);
          if (pRes.value) {
            routes.push({
              method,
              path: joinRoutePaths(prefix, pRes.value),
              line: lineIdx,
              handler: extractGoHandlerName(args[args.length - 1]),
              framework: callName === "Method" ? "Chi" : "Gin/Echo",
              ownerFunc: recv?.fromFuncParam,
            });
          }
        }
      } else if (callName in GO_METHODS && args.length >= 1) {
        const pRes = resolveStringExpression(args[0], constants);
        if (pRes.value && (pRes.value.startsWith("/") || prefix)) {
          const isChiStyle =
            callName[0] === callName[0].toUpperCase() &&
            callName.length > 1 &&
            callName[1] === callName[1].toLowerCase() &&
            callName !== "Any";
          routes.push({
            method: GO_METHODS[callName],
            path: joinRoutePaths(prefix, pRes.value),
            line: lineIdx,
            handler: extractGoHandlerName(args[args.length - 1]),
            framework: isChiStyle ? "Chi" : "Gin/Echo",
            ownerFunc: recv?.fromFuncParam,
          });
        }
      }
    }

    // Detect cross-function / cross-package group handoff: e.g. user.RegisterRoutes(v1)
    const handoffRe =
      /^(?:([A-Za-z_]\w*)\.)?([A-Za-z_]\w*)\s*\(([^)]+)\)\s*$/.exec(trimmed);
    if (handoffRe && !trimmed.startsWith("func ")) {
      const pkgOrObj = handoffRe[1];
      const fnName = handoffRe[2];
      if (!(fnName in GO_METHODS) && fnName !== "Group" && fnName !== "Use") {
        const callArgs = splitTopLevelCommas(handoffRe[3]);
        for (const arg of callArgs) {
          const found = lookupVar(arg.trim());
          if (found && found.prefix) {
            mounts.push({
              kind: "go-call",
              prefix: found.prefix,
              targetModule: pkgOrObj,
              targetSymbol: fnName,
              ownerFunc: found.fromFuncParam || currentFuncName(),
            });
          }
        }
      }
    }

    // Update brace depth at end of line
    for (const ch of line) {
      if (ch === "{") braceDepth++;
      else if (ch === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
        while (
          scopes.length > 1 &&
          braceDepth < scopes[scopes.length - 1].braceDepth
        ) {
          scopes.pop();
        }
      }
    }

    offset += line.length + 1;
  }

  return { file, routes, constants, mounts };
}

function isHttpMethodLiteral(expr: string): boolean {
  return extractHttpMethodLiteral(expr) !== undefined;
}

function extractHttpMethodLiteral(expr: string): HttpMethod | undefined {
  const lit = unquoteStringLiteral(expr);
  const candidate = lit ? lit.toUpperCase() : expr.trim().toUpperCase();
  const m = /(?:^|\.)(?:METHOD)?(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)$/.exec(
    candidate,
  );
  return m ? (m[1] as HttpMethod) : undefined;
}

function extractGoHandlerName(arg: string | undefined): string | undefined {
  if (!arg) return undefined;
  const trimmed = arg.trim();
  if (!trimmed || trimmed.startsWith("func(") || trimmed.startsWith("func (")) {
    return undefined;
  }
  const m = /^([A-Za-z_][\w.]*)$/.exec(trimmed);
  return m ? m[1] : undefined;
}

// ---------------------------------------------------------------------------
// 3. TypeScript / JavaScript (NestJS, Express, Koa, Fastify, Hono)
// ---------------------------------------------------------------------------

interface TsImportInfo {
  module: string;
  exportedName: string;
}

function parseTsJsRoutes(file: string, text: string): FileRouteAnalysis {
  const clean = stripComments(text, "c");
  const code = codeMask(clean);
  const lineStarts = buildLineStarts(clean);
  const constants: Record<string, string> = {};
  const routes: RawRoute[] = [];
  const mounts: RouteMount[] = [];
  let servicePrefix: ServicePrefix | undefined;

  // 1. Collect string constants
  const constRe =
    /\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::\s*string\s*)?=\s*([^\n;]+)/g;
  let m: RegExpExecArray | null;
  while ((m = constRe.exec(clean)) !== null) {
    if (!code[m.index]) continue;
    const res = resolveStringExpression(m[2].trim(), constants);
    if (res.resolved && res.value && !m[2].includes("require(")) {
      constants[m[1]] = res.value;
    }
  }

  // 2. Collect imports & CommonJS requires for cross-file router mounts
  const imports = new Map<string, TsImportInfo>();
  const defaultImportRe =
    /\bimport\s+([A-Za-z_$][\w$]*)\s+from\s+(['"])([^'"]+)\2/g;
  while ((m = defaultImportRe.exec(clean)) !== null) {
    if (!code[m.index]) continue;
    imports.set(m[1], { module: m[3], exportedName: "default" });
  }
  const namedImportRe =
    /\bimport\s*\{([^}]+)\}\s*from\s+(['"])([^'"]+)\2/g;
  while ((m = namedImportRe.exec(clean)) !== null) {
    if (!code[m.index]) continue;
    for (const spec of splitTopLevelCommas(m[1])) {
      const asMatch = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(
        spec.trim(),
      );
      if (asMatch) {
        const exportedName = asMatch[1];
        const localName = asMatch[2] || exportedName;
        imports.set(localName, { module: m[3], exportedName });
      }
    }
  }
  const requireRe =
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*(['"])([^'"]+)\2\s*\)/g;
  while ((m = requireRe.exec(clean)) !== null) {
    if (!code[m.index]) continue;
    imports.set(m[1], { module: m[3], exportedName: "default" });
  }

  // 3. Detect NestJS app.setGlobalPrefix('api/v1')
  const globalPrefixRe = /\bsetGlobalPrefix\s*\(\s*([^,)]+)/g;
  let globalPrefixMatch: RegExpExecArray | null;
  do { globalPrefixMatch = globalPrefixRe.exec(clean); } while (globalPrefixMatch && !code[globalPrefixMatch.index]);
  if (globalPrefixMatch) {
    const res = resolveStringExpression(globalPrefixMatch[1], constants);
    if (res.resolved && res.value && res.value !== "/") {
      const norm = file.replace(/\\/g, "/");
      const srcIdx = norm.lastIndexOf("/src/");
      const dir = srcIdx >= 0 ? file.slice(0, srcIdx) : path.dirname(file);
      servicePrefix = {
        dir,
        prefix: normalizeRoutePath(res.value),
        language: "ts",
      };
    }
  }

  // 4. Parse NestJS / Routing-Controllers decorators
  parseNestDecorators(clean, code, lineStarts, constants, routes);

  // 4.5. Parse Next.js (app/api/.../route.ts, pages/api/...) and Nuxt (server/api/...) file-based API routes
  parseFileBasedTsRoutes(file, clean, lineStarts, routes);

  const isFastifyFile = /from\s*['"]fastify['"]/.test(clean);
  // 5. Parse Express / Koa / Fastify / Hono routers & cross-file mounts
  const routerPrefixes = new Map<string, string>();
  const routerVars = new Set<string>();
  const localMounts: Array<{ targetVar: string; parentVar: string; prefix: string; expressions?: string[] }> = [];

  // Detect `const router = express.Router()`, `new Router({ prefix: '/api' })`, `new Hono().basePath('/api')`
  const routerDeclRe =
    /\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^\n;]+)/g;
  while ((m = routerDeclRe.exec(clean)) !== null) {
    if (!code[m.index]) continue;
    const varName = m[1];
    const rhs = m[2];
    if (/\b(?:Router|Hono)\s*\(/.test(rhs) || /\.basePath\s*\(/.test(rhs)) {
      routerVars.add(varName);
      const prefixObj = /\bprefix\s*:\s*([^,}\n]+)/.exec(rhs);
      if (prefixObj) {
        const res = resolveStringExpression(prefixObj[1], constants);
        if (res.value) routerPrefixes.set(varName, res.value);
      }
      const basePathMatch = /\.basePath\s*\(\s*([^)]+)\)/.exec(rhs);
      if (basePathMatch) {
        const res = resolveStringExpression(basePathMatch[1], constants);
        if (res.value) routerPrefixes.set(varName, res.value);
      }
    }
  }

  // Detect default export router variable (export default router / module.exports = router)
  let defaultExportVar: string | undefined;
  const expDef = /\bexport\s+default\s+([A-Za-z_$][\w$]*)\b/.exec(clean);
  if (expDef && !["function", "async", "class"].includes(expDef[1])) defaultExportVar = expDef[1];
  const cjsExp = /\bmodule\.exports\s*=\s*([A-Za-z_$][\w$]*)\b/.exec(clean);
  if (!defaultExportVar && cjsExp) defaultExportVar = cjsExp[1];

  const isLocalRouterVar = (name: string): boolean =>
    routerVars.has(name) ||
    name === defaultExportVar ||
    /router|routes/i.test(name);

  const functionOwners: Array<{ start: number; end: number; owner: string }> = [];
  const functionRe = /\bexport\s+(?:(default)\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/g;
  let fn: RegExpExecArray | null;
  while ((fn = functionRe.exec(clean)) !== null) {
    if (!code[fn.index]) continue;
    const openParen = fn.index + fn[0].length - 1;
    const closeParen = findMatchingDelimiter(clean, openParen, "(", ")");
    const brace = clean.indexOf("{", closeParen + 1);
    if (closeParen <= openParen || brace < 0) continue;
    const end = findMatchingDelimiter(clean, brace, "{", "}");
    if (end > brace) functionOwners.push({ start: brace, end, owner: fn[1] ? "default" : fn[2] });
  }

  // Express/Koa/Fastify/Hono method calls: app.get('/users', handler)
  const callRe =
    /\b([A-Za-z_$][\w$]*)\.(get|post|put|delete|del|patch|head|options|all|use|register|route)\s*[<(]/g;
  while ((m = callRe.exec(clean)) !== null) {
    if (!code[m.index]) continue;
    const recv = m[1];
    const methodKey = m[2];
    let openIdx = m.index + m[0].length - 1;
    if (clean[openIdx] === "<") {
      const genericEnd = findMatchingDelimiter(clean, openIdx, "<", ">");
      if (genericEnd <= openIdx) continue;
      openIdx = genericEnd + 1;
      while (/\s/.test(clean[openIdx] ?? "")) openIdx++;
      if (clean[openIdx] !== "(") continue;
    }
    const closeIdx = findMatchingDelimiter(clean, openIdx, "(", ")");
    if (closeIdx <= openIdx) continue;

    const line = offsetToLine(lineStarts, m.index);
    const args = splitTopLevelCommas(clean.slice(openIdx + 1, closeIdx));
    const localPrefix = routerPrefixes.get(recv) || "";
    const ownerVar = isLocalRouterVar(recv)
      ? recv === defaultExportVar
        ? "default"
        : recv
      : functionOwners.find((owner) => owner.start < m!.index && m!.index < owner.end)?.owner;

    if (methodKey === "use") {
      // app.use('/api/v1', userRouter) or router.use('/users', auth, userRouter)
      if (args.length >= 2) {
        const pRes = resolveStringExpression(args[0], constants);
        const mountPrefix = pRes.value ? joinRoutePaths(localPrefix, pRes.value) : localPrefix;
        if (pRes.value || !pRes.resolved) {
          for (let ai = 1; ai < args.length; ai++) {
            const argName = args[ai].trim();
            const imp = imports.get(argName);
            if (imp) {
              mounts.push({
                kind: "ts-import",
                prefix: mountPrefix,
                ownerVar,
                targetModule: imp.module,
                targetSymbol: imp.exportedName,
                unresolvedPrefixParts: !pRes.resolved ? [JSON.stringify(localPrefix), args[0]] : undefined,
              });
            } else if (routerVars.has(argName)) {
              // Record intra-file router mount; applied after full scan so declaration order doesn't matter
              localMounts.push({ targetVar: argName, parentVar: recv, prefix: mountPrefix,
                expressions: !pRes.resolved ? [JSON.stringify(localPrefix), args[0]] : undefined });
            }
          }
        }
      }
      continue;
    }

    if (methodKey === "register") {
      // Fastify: fastify.register(userRoutes, { prefix: '/api/v1' })
      if (args.length >= 1) {
        const targetName = args[0].trim();
        const imp = imports.get(targetName);
        if (imp) {
          let regPrefix = localPrefix;
          if (args[1]) {
            const pm = /\bprefix\s*:\s*([^,}\n]+)/.exec(args[1]);
            if (pm) {
              const pRes = resolveStringExpression(pm[1], constants);
              if (pRes.value) regPrefix = joinRoutePaths(localPrefix, pRes.value);
            }
          }
          mounts.push({
            kind: "ts-import",
            prefix: regPrefix || "/",
            ownerVar,
            targetModule: imp.module,
            targetSymbol: imp.exportedName,
          });
        }
      }
      continue;
    }

    if (methodKey === "route") {
      // Hono: app.route('/users', userApp)
      if (args.length >= 2) {
        const pRes = resolveStringExpression(args[0], constants);
        const imp = imports.get(args[1].trim());
        if (pRes.value && imp) {
          mounts.push({
            kind: "ts-import",
            prefix: joinRoutePaths(localPrefix, pRes.value),
            ownerVar,
            targetModule: imp.module,
            targetSymbol: imp.exportedName,
          });
          continue;
        }
      }
      // Express: router.route('/users').get(h1).post(h2)
      if (args.length === 1) {
        const pRes = resolveStringExpression(args[0], constants);
        if (pRes.value) {
          const tail = clean.slice(closeIdx + 1, closeIdx + 300);
          const chainRe = /\.(get|post|put|delete|patch|head|options|all)\s*\(/g;
          let cm2: RegExpExecArray | null;
          while ((cm2 = chainRe.exec(tail)) !== null) {
            // Stop chaining if we hit a semicolon before this call
            if (tail.slice(0, cm2.index).includes(";")) break;
            routes.push({
              method: EXPRESS_METHODS[cm2[1]],
              path: joinRoutePaths(localPrefix, pRes.value),
              line,
              framework: "Express/Koa",
              ownerVar,
            });
          }
        }
      }
      continue;
    }

    if (methodKey in EXPRESS_METHODS && args.length >= 2) {
      // Avoid false positives like map.get('key') or headers.get('x-id')
      if (
        /^(?:map|cache|headers|params|query|searchParams|cookies|store|config|env|localStorage|sessionStorage|axios|httpClient)$/i.test(
          recv,
        ) || /^(?:axios|got|ky|superagent)(?:\/|$)/.test(imports.get(recv)?.module ?? "")
      ) {
        continue;
      }
      const pRes = resolveStringExpression(args[0], constants);
      if ((!pRes.resolved || pRes.value) && (pRes.value.startsWith("/") || localPrefix || !pRes.resolved)) {
        const framework: RouteFramework = /fastify/i.test(recv) || isFastifyFile
          ? "Fastify"
          : /hono/i.test(recv)
            ? "Hono"
            : "Express/Koa";
        routes.push({
          method: EXPRESS_METHODS[methodKey],
          path: joinRoutePaths(localPrefix, pRes.value),
          unresolvedParts: !pRes.resolved ? [JSON.stringify(localPrefix), args[0]] : undefined,
          line,
          handler: extractJsHandlerName(args[args.length - 1]),
          framework,
          ownerVar,
        });
      }
    }
  }

  // Expand each local mount as an alternative, propagating nested parents and
  // retaining the outer owner for subsequent cross-file mount resolution.
  if (localMounts.length) {
    interface LocalContext { prefix: string; owner?: string; expressions: string[] }
    const contexts = (variable: string, ancestors = new Set<string>()): LocalContext[] => {
      if (ancestors.has(variable)) return [];
      const parents = localMounts.filter((mount) => mount.targetVar === variable);
      if (!parents.length) return [{ prefix: "", owner: isLocalRouterVar(variable) ? variable === defaultExportVar ? "default" : variable : undefined, expressions: [] }];
      const next = new Set(ancestors).add(variable);
      return parents.flatMap((mount) => contexts(mount.parentVar, next).map((parent) => ({
        prefix: joinRoutePaths(parent.prefix, mount.prefix), owner: parent.owner,
        expressions: [...parent.expressions, ...(mount.expressions ?? [JSON.stringify(mount.prefix)])],
      })));
    };
    const originalVar = (owner: string) => owner === "default" ? defaultExportVar ?? owner : owner;
    const expanded = routes.flatMap((route) => {
      if (!route.ownerVar || !localMounts.some((mount) => mount.targetVar === originalVar(route.ownerVar!))) return [route];
      return contexts(originalVar(route.ownerVar)).map((parent) => ({
        ...route, path: joinRoutePaths(parent.prefix, route.path), ownerVar: parent.owner,
        unresolvedParts: [...parent.expressions, ...(route.unresolvedParts ?? [JSON.stringify(route.path)])],
      }));
    });
    routes.length = 0;
    for (const route of expanded) routes.push(route);
    const expandedMounts = mounts.flatMap((mount) => {
      if (!mount.ownerVar || !localMounts.some((local) => local.targetVar === originalVar(mount.ownerVar!))) return [mount];
      return contexts(originalVar(mount.ownerVar)).map((parent) => ({
        ...mount, prefix: joinRoutePaths(parent.prefix, mount.prefix), ownerVar: parent.owner,
        unresolvedPrefixParts: [...parent.expressions, ...(mount.unresolvedPrefixParts ?? [JSON.stringify(mount.prefix)])],
      }));
    });
    mounts.length = 0;
    for (const mount of expandedMounts) mounts.push(mount);
  }

  const exportAliases: Record<string, string> = {};
  const exportRe = /\bexport\s*\{([^}]+)\}(?!\s*from\b)/g;
  while ((m = exportRe.exec(clean)) !== null) {
    if (!code[m.index]) continue;
    for (const expression of splitTopLevelCommas(m[1])) {
      const alias = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(expression.trim());
      if (alias) exportAliases[alias[2] ?? alias[1]] = alias[1] === defaultExportVar ? "default" : alias[1];
    }
  }
  return { file, routes, constants, mounts, servicePrefix, exportAliases };
}

function parseNestDecorators(
  clean: string,
  code: Uint8Array,
  lineStarts: number[],
  constants: Record<string, string>,
  routes: RawRoute[],
): void {
  const controllerRe =
    /@(?:Controller|JsonController)\s*\(([\s\S]*?)\)\s*(?:@[A-Za-z_$][\w$]*(?:\([^)]*\))?\s*)*(?:export\s+)?(?:default\s+)?class\s+([A-Za-z_$][\w$]*)[^{]*\{/g;
  let cm: RegExpExecArray | null;
  while ((cm = controllerRe.exec(clean)) !== null) {
    if (!code[cm.index]) continue;
    const rawCtrlArgs = cm[1].trim();
    const className = cm[2];
    const openBrace = cm.index + cm[0].length - 1;
    const closeBrace = findMatchingDelimiter(clean, openBrace, "{", "}");
    if (closeBrace <= openBrace) continue;

    const classPrefixes = extractNestControllerPaths(rawCtrlArgs, constants);
    const body = clean.slice(openBrace + 1, closeBrace);
    const bodyOffset = openBrace + 1;

    const methodDecRe =
      /@(Get|Post|Put|Delete|Patch|Head|Options|All)\s*(?:\(([^)]*)\))?/g;
    let mm: RegExpExecArray | null;
    while ((mm = methodDecRe.exec(body)) !== null) {
      if (!code[bodyOffset + mm.index]) continue;
      const decName = mm[1];
      const decArgs = (mm[2] || "").trim();
      const line = offsetToLine(lineStarts, bodyOffset + mm.index);

      // Extract handler method name right after decorator(s)
      const afterDec = body.slice(mm.index + mm[0].length, mm.index + mm[0].length + 250);
      const fnMatch =
        /(?:@[A-Za-z_$][\w$]*(?:\([^)]*\))?\s*)*(?:public\s+|private\s+|protected\s+)?(?:async\s+)?([A-Za-z_$][\w$]*)\s*\(/.exec(
          afterDec,
        );
      const handler = fnMatch?.[1];

      const methodPaths = decArgs
        ? extractArrayOrSingleExprs(decArgs).map(
            (e) => resolveStringExpression(e, constants).value,
          )
        : [""];

      for (const cp of classPrefixes) {
        for (const mp of methodPaths) {
          routes.push({
            method: NEST_METHOD_DECORATORS[decName],
            path: joinRoutePaths(cp, mp),
            line,
            container: className,
            handler,
            framework: "NestJS",
          });
        }
      }
    }
  }
}

function extractNestControllerPaths(
  rawArgs: string,
  constants: Record<string, string>,
): string[] {
  if (!rawArgs) return [""];
  // Handle @Controller({ path: 'users', version: '1' })
  if (rawArgs.startsWith("{") && rawArgs.endsWith("}")) {
    const pathMatch = /\bpath\s*:\s*([^,}\n]+)/.exec(rawArgs);
    if (!pathMatch) return [""];
    return extractArrayOrSingleExprs(pathMatch[1]).map(
      (e) => resolveStringExpression(e, constants).value,
    );
  }
  const firstArg = splitTopLevelCommas(rawArgs)[0] || "";
  return extractArrayOrSingleExprs(firstArg).map(
    (e) => resolveStringExpression(e, constants).value,
  );
}

function extractJsHandlerName(arg: string | undefined): string | undefined {
  if (!arg) return undefined;
  const trimmed = arg.trim();
  if (
    !trimmed ||
    trimmed.includes("=>") ||
    trimmed.startsWith("function") ||
    trimmed.startsWith("async")
  ) {
    return undefined;
  }
  const m = /^([A-Za-z_$][\w$.]*)$/.exec(trimmed);
  return m ? m[1] : undefined;
}

/**
 * Extract Next.js App Router (`app/api/.../route.ts`), Pages Router (`pages/api/...`),
 * and Nuxt (`server/api/...`) file-system API routes.
 */
function parseFileBasedTsRoutes(
  file: string,
  clean: string,
  lineStarts: number[],
  routes: RawRoute[],
): void {
  const norm = file.replace(/\\/g, "/");

  // Next.js App Router: .../app/api/.../route.{ts,tsx,js,jsx,mjs}
  const appRouterMatch = /(?:^|\/)(?:src\/)?app(\/api(?:\/.*)?)\/route\.[cm]?[jt]sx?$/i.exec(
    norm,
  );
  if (appRouterMatch) {
    const routePath = nextSegmentPathToRoute(appRouterMatch[1]);
    const exportFnRe =
      /\bexport\s+(?:async\s+function|const|let|var)\s+(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\b/g;
    let m: RegExpExecArray | null;
    while ((m = exportFnRe.exec(clean)) !== null) {
      routes.push({
        method: m[1] as HttpMethod,
        path: routePath,
        line: offsetToLine(lineStarts, m.index),
        handler: m[1],
        framework: "Express/Koa",
      });
    }
    return;
  }

  // Next.js Pages Router: .../pages/api/...
  const pagesApiMatch = /(?:^|\/)(?:src\/)?pages(\/api\/.+)\.[cm]?[jt]sx?$/i.exec(
    norm,
  );
  if (pagesApiMatch) {
    let rawPath = pagesApiMatch[1];
    if (rawPath.endsWith("/index")) rawPath = rawPath.slice(0, -"/index".length);
    const exportDef = /\bexport\s+default\b/.exec(clean);
    if (exportDef) {
      routes.push({
        method: "ANY",
        path: nextSegmentPathToRoute(rawPath),
        line: offsetToLine(lineStarts, exportDef.index),
        handler: "default",
        framework: "Express/Koa",
      });
    }
    return;
  }

  // Nuxt server/api/.../users.[id].get.ts
  const nuxtApiMatch = /(?:^|\/)server(\/api\/.+?)(?:\.(get|post|put|delete|patch|head|options))?\.[cm]?[jt]s$/i.exec(
    norm,
  );
  if (nuxtApiMatch) {
    let rawPath = nuxtApiMatch[1];
    if (rawPath.endsWith("/index")) rawPath = rawPath.slice(0, -"/index".length);
    const method: HttpMethod = nuxtApiMatch[2]
      ? (nuxtApiMatch[2].toUpperCase() as HttpMethod)
      : "ANY";
    const defMatch = /\bexport\s+default\b/.exec(clean);
    if (defMatch) {
      routes.push({
        method,
        path: nextSegmentPathToRoute(rawPath),
        line: offsetToLine(lineStarts, defMatch.index),
        handler: "default",
        framework: "Hono",
      });
    }
  }
}

function nextSegmentPathToRoute(raw: string): string {
  const segs = raw
    .split("/")
    .filter(Boolean)
    // Strip Next.js route groups like (admin)
    .filter((s) => !(s.startsWith("(") && s.endsWith(")")))
    .map((s) => {
      // [...slug] or [[...slug]] -> *slug
      const catchAll = /^\[{1,2}\.\.\.([^\]]+)\]{1,2}$/.exec(s);
      if (catchAll) return `*${catchAll[1]}`;
      // [id] -> {id}
      const param = /^\[([^\]]+)\]$/.exec(s);
      if (param) return `{${param[1]}}`;
      return s;
    });
  return normalizeRoutePath("/" + segs.join("/"));
}

// ---------------------------------------------------------------------------
// 4. Python (FastAPI, Flask, Django)
// ---------------------------------------------------------------------------

interface PyImportInfo {
  module: string;
  symbol?: string;
}

function parsePythonRoutes(file: string, text: string): FileRouteAnalysis {
  const clean = stripComments(text, "py");
  const code = codeMask(clean, "py");
  const lineStarts = buildLineStarts(clean);
  const constants: Record<string, string> = {};
  const routes: RawRoute[] = [];
  const mounts: RouteMount[] = [];

  // 1. Collect module-level string constants
  const constRe = /^\s*([A-Z_][A-Z0-9_]*)\s*(?::[^=\n]+)?=\s*(.+)$/gm;
  let m: RegExpExecArray | null;
  while ((m = constRe.exec(clean)) !== null) {
    const res = resolveStringExpression(m[2].trim(), constants);
    if (res.resolved && res.value) constants[m[1]] = res.value;
  }
  // Pydantic/BaseSettings class defaults accessed via settings.API_PREFIX.
  const instanceRe = /^([A-Za-z_]\w*)\s*=\s*([A-Za-z_]\w*)\s*\(\s*\)/gm;
  while ((m = instanceRe.exec(clean)) !== null) {
    for (const [name, value] of Object.entries(constants)) {
      if (!name.includes(".")) {
        constants[`${m[1]}.${name}`] = value;
        constants[`${m[2]}.${name}`] = value;
      }
    }
  }

  // 2. Collect imports for cross-file include_router / register_blueprint
  const imports = new Map<string, PyImportInfo>();
  const fromImportRe =
    /^from\s+(\.+[\w.]*|[\w.]+)\s+import\s+([^\n]+)/gm;
  while ((m = fromImportRe.exec(clean)) !== null) {
    const mod = m[1];
    for (const part of splitTopLevelCommas(m[2].replace(/[()]/g, ""))) {
      const asMatch = /^([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?$/.exec(
        part.trim(),
      );
      if (asMatch) {
        const sym = asMatch[1];
        const alias = asMatch[2] || sym;
        // Could be importing a submodule (from app.routers import users) or a symbol (from .users import router)
        imports.set(alias, { module: mod, symbol: sym });
      }
    }
  }
  const plainImportRe = /^import\s+([\w.]+)(?:\s+as\s+([A-Za-z_]\w*))?/gm;
  while ((m = plainImportRe.exec(clean)) !== null) {
    const mod = m[1];
    const alias = m[2] || mod.split(".")[0];
    imports.set(alias, { module: mod });
  }

  // 3. Detect APIRouter(prefix=...) and Blueprint(..., url_prefix=...)
  const routerPrefixes = new Map<string, string>();
  const routerKinds = new Map<string, "FastAPI" | "Flask">();

  const routerDeclRe =
    /\b([A-Za-z_]\w*)\s*=\s*(APIRouter|FastAPI|Blueprint|Flask)\s*\(/g;
  while ((m = routerDeclRe.exec(clean)) !== null) {
    const varName = m[1];
    const ctor = m[2];
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingDelimiter(clean, openIdx, "(", ")");
    if (closeIdx <= openIdx) continue;
    const args = splitTopLevelCommas(clean.slice(openIdx + 1, closeIdx));
    routerKinds.set(
      varName,
      ctor === "APIRouter" || ctor === "FastAPI" ? "FastAPI" : "Flask",
    );
    for (const arg of args) {
      const kv = /^(?:prefix|url_prefix)\s*=\s*([\s\S]+)$/.exec(arg);
      if (kv) {
        const res = resolveStringExpression(kv[1], constants);
        if (res.value) routerPrefixes.set(varName, res.value);
      }
    }
  }

  // 4. Detect FastAPI / Flask decorators: @router.get("/items"), @bp.route("/x", methods=["POST"])
  const decRe =
    /@([A-Za-z_]\w*)\.(get|post|put|delete|patch|head|options|route|api_route)\s*\(/g;
  while ((m = decRe.exec(clean)) !== null) {
    if (!code[m.index]) continue;
    const varName = m[1];
    const decMethod = m[2];
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingDelimiter(clean, openIdx, "(", ")");
    if (closeIdx <= openIdx) continue;

    const line = offsetToLine(lineStarts, m.index);
    const args = splitTopLevelCommas(clean.slice(openIdx + 1, closeIdx));
    if (!args.length) continue;

    const pathExpr = /^path\s*=\s*([\s\S]+)$/.exec(args[0])
      ? /^path\s*=\s*([\s\S]+)$/.exec(args[0])![1]
      : args[0];
    const pRes = resolveStringExpression(pathExpr, constants);
    const prefix = routerPrefixes.get(varName) || "";
    const fullPath = joinRoutePaths(prefix, pRes.value);

    // Find next def / async def
    const after = clean.slice(closeIdx + 1, closeIdx + 400);
    const defMatch = /(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(after);
    const handler = defMatch?.[1];

    let methods: HttpMethod[];
    if (decMethod === "route" || decMethod === "api_route") {
      methods = extractPythonMethodsArg(args);
    } else {
      methods = [decMethod.toUpperCase() as HttpMethod];
    }

    const framework: RouteFramework =
      routerKinds.get(varName) ||
      (decMethod === "route" ? "Flask" : "FastAPI");
    const ownerVar =
      varName !== "app" ? varName : undefined;

    for (const method of methods) {
      routes.push({
        method,
        path: fullPath,
        line,
        handler,
        framework,
        ownerVar,
        localPrefix: framework === "Flask" ? prefix : undefined,
      });
    }
  }

  // 5. Detect include_router / register_blueprint cross-file mounts
  const pyMountRe =
    /\b([A-Za-z_]\w*)\.(include_router|register_blueprint)\s*\(/g;
  while ((m = pyMountRe.exec(clean)) !== null) {
    if (!code[m.index]) continue;
    const callerVar = m[1];
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingDelimiter(clean, openIdx, "(", ")");
    if (closeIdx <= openIdx) continue;
    const args = splitTopLevelCommas(clean.slice(openIdx + 1, closeIdx));
    if (!args.length) continue;

    const targetExpr = args[0].trim();
    let mountPrefix = routerPrefixes.get(callerVar) || "";
    const prefixParts = [JSON.stringify(mountPrefix)];
    let unresolvedPrefix = false;
    let overrideTargetPrefix = false;
    for (const arg of args.slice(1)) {
      const kv = /^(?:prefix|url_prefix)\s*=\s*([\s\S]+)$/.exec(arg);
      if (kv) {
        overrideTargetPrefix ||= m[2] === "register_blueprint";
        const pRes = resolveStringExpression(kv[1], constants);
        prefixParts.push(kv[1]);
        unresolvedPrefix ||= !pRes.resolved;
        if (pRes.value) mountPrefix = joinRoutePaths(mountPrefix, pRes.value);
      }
    }

    const resolvedTarget = resolvePythonMountTarget(targetExpr, imports);
    if (resolvedTarget) {
      mounts.push({
        kind: "py-import",
        prefix: mountPrefix || "/",
        ownerVar: callerVar !== "app" ? callerVar : undefined,
        targetModule: resolvedTarget.module,
        targetSymbol: resolvedTarget.symbol,
        unresolvedPrefixParts: unresolvedPrefix ? prefixParts : undefined,
        overrideTargetPrefix,
        ownerPrefix: routerPrefixes.get(callerVar),
      });
    }
  }

  // 6. Detect Django path(...) / re_path(...) / url(...)
  // Only consider Django calls in files that reference django.urls or urlpatterns
  if (/\b(?:urlpatterns|django\.urls|django\.conf\.urls)\b/.test(clean)) {
    const djangoRe = /\b(path|re_path|url)\s*\(/g;
    while ((m = djangoRe.exec(clean)) !== null) {
      if (!code[m.index]) continue;
      const fn = m[1];
      const openIdx = m.index + m[0].length - 1;
      const closeIdx = findMatchingDelimiter(clean, openIdx, "(", ")");
      if (closeIdx <= openIdx) continue;

      const line = offsetToLine(lineStarts, m.index);
      const args = splitTopLevelCommas(clean.slice(openIdx + 1, closeIdx));
      if (args.length < 2) continue;

      const pRes = resolveStringExpression(args[0], constants);
      const cleanedPath =
        fn === "re_path" || fn === "url"
          ? simplifyDjangoRegexPath(pRes.value)
          : pRes.value;

      const includeMatch = /\binclude\s*\(\s*(?:\(\s*)?(['"])([^'"]+)\1/.exec(
        args[1],
      );
      if (includeMatch) {
        mounts.push({
          kind: "django-include",
          prefix: normalizeRoutePath(cleanedPath),
          targetModule: includeMatch[2],
        });
      } else {
        routes.push({
          method: "ANY",
          path: normalizeRoutePath(cleanedPath),
          line,
          handler: extractPythonViewName(args[1]),
          framework: "Django",
        });
      }
    }
  }

  return { file, routes, constants, mounts };
}

function extractPythonMethodsArg(args: string[]): HttpMethod[] {
  for (const arg of args) {
    const kv = /^methods\s*=\s*([\s\S]+)$/.exec(arg);
    if (kv) {
      const items = extractArrayOrSingleExprs(kv[1]);
      const methods = items
        .map(extractHttpMethodLiteral)
        .filter((x): x is HttpMethod => !!x);
      if (methods.length) return methods;
    }
  }
  return ["GET"];
}

function resolvePythonMountTarget(
  targetExpr: string,
  imports: Map<string, PyImportInfo>,
): { module: string; symbol?: string } | undefined {
  // Case 1: users.router (module attribute access)
  const dotIdx = targetExpr.indexOf(".");
  if (dotIdx > 0) {
    const base = targetExpr.slice(0, dotIdx);
    const attr = targetExpr.slice(dotIdx + 1);
    const imp = imports.get(base);
    if (!imp) return undefined;
    const fullMod = imp.symbol ? `${imp.module}${imp.module.endsWith(".") ? "" : "."}${imp.symbol}` : imp.module;
    return { module: fullMod, symbol: attr };
  }
  // Case 2: direct imported symbol (e.g. from .users import router as user_router)
  const imp = imports.get(targetExpr);
  if (!imp) return undefined;
  return { module: imp.module, symbol: imp.symbol };
}

function simplifyDjangoRegexPath(raw: string): string {
  return raw
    .replace(/^\^/, "")
    .replace(/\$$/, "")
    .replace(/\(\?P<([A-Za-z_]\w*)>[^)]+\)/g, "<$1>");
}

function extractPythonViewName(arg: string): string | undefined {
  const m = /^([A-Za-z_][\w.]*)/.exec(arg.trim());
  return m ? m[1] : undefined;
}

// ---------------------------------------------------------------------------
// 5. Rust (Actix-web, Axum, Rocket)
// ---------------------------------------------------------------------------

function parseRustRoutes(file: string, text: string): FileRouteAnalysis {
  const clean = stripComments(text, "rust");
  const code = codeMask(clean, "rust");
  const lineStarts = buildLineStarts(clean);
  const constants: Record<string, string> = {};
  const routes: RawRoute[] = [];
  const mounts: RouteMount[] = [];

  const constRe = /\bconst\s+([A-Z_][A-Z0-9_]*)\s*:\s*&str\s*=\s*([^;]+);/g;
  let m: RegExpExecArray | null;
  while ((m = constRe.exec(clean)) !== null) {
    const res = resolveStringExpression(m[2].trim(), constants);
    if (res.resolved && res.value) constants[m[1]] = res.value;
  }

  const isRocketFile = /\brocket::/.test(clean);
  // 1. Attribute macros: #[get("/users/{id}")], #[post("/create")], #[route("/x", method = "GET")]
  const attrRe =
    /#\[\s*(?:actix_web::|rocket::)?(get|post|put|delete|patch|head|options|route)\s*\(([^)]*)\)\s*\]/g;
  while ((m = attrRe.exec(clean)) !== null) {
    if (!code[m.index]) continue;
    const attrName = m[1];
    const args = splitTopLevelCommas(m[2]);
    if (!args.length) continue;
    const pRes = resolveStringExpression(args[0], constants);
    if (!pRes.value) continue;

    const line = offsetToLine(lineStarts, m.index);
    const after = clean.slice(m.index + m[0].length, m.index + m[0].length + 250);
    const fnMatch = /\bfn\s+([A-Za-z_]\w*)\s*[<(]/.exec(after);
    const handler = fnMatch?.[1];

    let method: HttpMethod =
      attrName === "route" ? "ANY" : (attrName.toUpperCase() as HttpMethod);
    if (attrName === "route") {
      for (const arg of args.slice(1)) {
        const kv = /^method\s*=\s*([\s\S]+)$/.exec(arg);
        if (kv) {
          const parsedM = extractHttpMethodLiteral(kv[1]);
          if (parsedM) method = parsedM;
        }
      }
    }

    const isRocket = /<[^>]+>/.test(pRes.value) || isRocketFile;
    routes.push({
      method,
      path: normalizeRoutePath(pRes.value),
      line,
      handler,
      framework: isRocket ? "Rocket" : "Actix",
      ownerService: handler,
    });
  }

  // 2. Actix web::scope("/api") ... .route("/users", web::get().to(h)) / .service(fn)
  parseRustScopedCalls(clean, code, lineStarts, constants, routes, mounts);

  // 3. Rocket .mount("/api/v1", routes![fn1, fn2])
  const mountRe = /\.mount\s*\(\s*([^,]+),\s*routes!\s*\[([^\]]*)\]/g;
  while ((m = mountRe.exec(clean)) !== null) {
    if (!code[m.index]) continue;
    const pRes = resolveStringExpression(m[1], constants);
    if (!pRes.value) continue;
    for (const sym of splitTopLevelCommas(m[2])) {
      const fnName = sym.includes("::") ? sym.slice(sym.lastIndexOf("::") + 2) : sym;
      if (fnName) {
        mounts.push({
          kind: "rust-service",
          prefix: normalizeRoutePath(pRes.value),
          targetSymbol: fnName.trim(),
        });
      }
    }
  }

  return { file, routes, constants, mounts };
}

function parseRustScopedCalls(
  clean: string,
  code: Uint8Array,
  lineStarts: number[],
  constants: Record<string, string>,
  routes: RawRoute[],
  mounts: RouteMount[],
): void {
  const functions: Array<{ name: string; start: number; end: number }> = [];
  const functionRe = /\bfn\s+([A-Za-z_]\w*)\s*(?:<[^>]*>\s*)?\(/g;
  let fm: RegExpExecArray | null;
  while ((fm = functionRe.exec(clean)) !== null) {
    const paren = fm.index + fm[0].length - 1;
    if (!code[fm.index]) continue;
    const signatureEnd = findMatchingDelimiter(clean, paren, "(", ")", true);
    const brace = clean.indexOf("{", signatureEnd + 1);
    const semi = clean.indexOf(";", signatureEnd + 1);
    if (signatureEnd < paren || brace < 0 || (semi >= 0 && semi < brace)) continue;
    const end = findMatchingDelimiter(clean, brace, "{", "}", true);
    if (end > brace) functions.push({ name: fm[1], start: brace, end });
  }
  const ownerAt = (offset: number) => functions.find((fn) => fn.start < offset && offset < fn.end)?.name;
  const scopeY = /(?:web::)?scope\s*\(/y;
  const nestY = /\.nest\s*\(/y;
  const routeY = /\.route\s*\(/y;
  const svcY = /\.service\s*\(/y;
  // Recursively scan web::scope(...) and .nest(...) blocks so nested prefixes compose cleanly.
  const scanRange = (start: number, end: number, prefix: string): void => {
    let i = start;
    while (i < end) {
      if (!code[i]) { i++; continue; }
      const c = clean.charCodeAt(i);
      // Fast-path: only check regexes on '.', 'w', or 's' ('.' = 46, 's' = 115, 'w' = 119)
      if (c === 119 || c === 115) {
        scopeY.lastIndex = i;
        const scopeMatch = scopeY.exec(clean);
        if (scopeMatch && i + scopeMatch[0].length <= end) {
          const openIdx = i + scopeMatch[0].length - 1;
          const closeIdx = findMatchingDelimiter(clean, openIdx, "(", ")");
          if (closeIdx > openIdx && closeIdx < end) {
            const pRes = resolveStringExpression(
              clean.slice(openIdx + 1, closeIdx),
              constants,
            );
            const nextPrefix = pRes.value ? joinRoutePaths(prefix, pRes.value) : prefix;
            // Scope chain runs until matching enclosing ')' or ';'
            const chainEnd = findRustChainEnd(clean, closeIdx + 1, end);
            scanRange(closeIdx + 1, chainEnd, nextPrefix);
            i = chainEnd;
            continue;
          }
        }
        i++;
        continue;
      }

      if (c !== 46) {
        i++;
        continue;
      }

      // Check Axum .nest("/api", Router::new()...)
      nestY.lastIndex = i;
      const nestMatch = nestY.exec(clean);
      if (nestMatch && i + nestMatch[0].length <= end) {
        const openIdx = i + nestMatch[0].length - 1;
        const closeIdx = findMatchingDelimiter(clean, openIdx, "(", ")");
        if (closeIdx > openIdx && closeIdx < end) {
          const inner = clean.slice(openIdx + 1, closeIdx);
          const commaIdx = findTopLevelCommaIndex(inner);
          if (commaIdx > 0) {
            const pRes = resolveStringExpression(inner.slice(0, commaIdx), constants);
            const nextPrefix = pRes.value ? joinRoutePaths(prefix, pRes.value) : prefix;
            const targetExpr = inner.slice(commaIdx + 1).trim();
            const factory = /^([A-Za-z_][\w:]*)\s*\(\s*\)$/.exec(targetExpr);
            if (factory) {
              mounts.push({
                kind: "rust-service",
                prefix: nextPrefix,
                ownerService: ownerAt(i),
                targetSymbol: factory[1].split("::").pop(),
              });
            } else {
              scanRange(openIdx + 1 + commaIdx + 1, closeIdx, nextPrefix);
            }
          }
          i = closeIdx + 1;
          continue;
        }
      }

      // Check .route("/path", get(h1).post(h2)) or .route("/path", web::get().to(h))
      routeY.lastIndex = i;
      const routeMatch = routeY.exec(clean);
      if (routeMatch && i + routeMatch[0].length <= end) {
        const openIdx = i + routeMatch[0].length - 1;
        const closeIdx = findMatchingDelimiter(clean, openIdx, "(", ")");
        if (closeIdx > openIdx && closeIdx < end) {
          const line = offsetToLine(lineStarts, i);
          const args = splitTopLevelCommas(clean.slice(openIdx + 1, closeIdx));
          if (args.length >= 2) {
            const pRes = resolveStringExpression(args[0], constants);
            if (pRes.value) {
              const handlerExpr = args[1];
              const actixMatch = /\bweb::(get|post|put|delete|patch|head)\s*\(\s*\)(?:\.to\s*\(\s*([A-Za-z_][\w:]*)\s*\))?/g;
              let am: RegExpExecArray | null;
              let found = false;
              while ((am = actixMatch.exec(handlerExpr)) !== null) {
                found = true;
                routes.push({
                  method: am[1].toUpperCase() as HttpMethod,
                  path: joinRoutePaths(prefix, pRes.value),
                  line,
                  handler: am[2],
                  framework: "Actix",
                });
              }
              if (!found) {
                const axumMatch = /\b(get|post|put|delete|patch|head|options|any)\s*\(\s*([A-Za-z_][\w:]*)?/g;
                while ((am = axumMatch.exec(handlerExpr)) !== null) {
                  found = true;
                  routes.push({
                    method:
                      am[1] === "any"
                        ? "ANY"
                        : (am[1].toUpperCase() as HttpMethod),
                    path: joinRoutePaths(prefix, pRes.value),
                    line,
                    handler: am[2],
                    framework: "Axum",
                    ownerService: ownerAt(i),
                  });
                }
              }
              if (!found) {
                routes.push({
                  method: "ANY",
                  path: joinRoutePaths(prefix, pRes.value),
                  line,
                  framework: "Axum",
                  ownerService: ownerAt(i),
                });
              }
            }
          }
          i = closeIdx + 1;
          continue;
        }
      }

      // Check Actix .service(handler_fn) inside a non-empty scope
      svcY.lastIndex = i;
      const svcMatch = svcY.exec(clean);
      if (svcMatch && i + svcMatch[0].length <= end) {
        const openIdx = i + svcMatch[0].length - 1;
        const closeIdx = findMatchingDelimiter(clean, openIdx, "(", ")");
        if (closeIdx > openIdx && closeIdx < end) {
          const inner = clean.slice(openIdx + 1, closeIdx).trim();
          if (/^(?:web::)?scope\s*\(/.test(inner)) {
            scanRange(openIdx + 1, closeIdx, prefix);
          } else if (prefix && /^[A-Za-z_][\w:]*$/.test(inner)) {
            const sym = inner.includes("::")
              ? inner.slice(inner.lastIndexOf("::") + 2)
              : inner;
            mounts.push({
              kind: "rust-service",
              prefix,
              targetSymbol: sym,
            });
          }
          i = closeIdx + 1;
          continue;
        }
      }

      i++;
    }
  };

  scanRange(0, clean.length, "");
}

function findRustChainEnd(text: string, start: number, limit: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = start; i < limit; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\" && i + 1 < limit) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth === 0) return i;
      depth--;
    } else if ((ch === ";" || ch === ",") && depth === 0) {
      return i;
    }
  }
  return limit;
}

function findTopLevelCommaIndex(text: string): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\" && i + 1 < text.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    } else if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
    } else if (ch === "," && depth === 0) {
      return i;
    }
  }
  return -1;
}
