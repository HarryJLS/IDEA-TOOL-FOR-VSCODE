import path from "node:path";

export const MAX_NAV_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOKENS = 200_000;
const MAX_XML_NODES = 50_000;

export interface TextSpan {
  /** 0-based line number */
  line: number;
  /** 0-based UTF-16 start column */
  startCol: number;
  /** 0-based UTF-16 end column */
  endCol: number;
}

export type TypeDeclKind =
  | "interface"
  | "class"
  | "abstract_class"
  | "enum"
  | "record"
  | "trait"
  | "impl";

export interface TypeRef {
  rawName: string;
  qualifiedName: string;
  simpleName: string;
}

export interface SuperTypeRef extends TypeRef {
  relation: "extends" | "implements";
  typeArgs: TypeRef[];
}

export interface MethodDecl {
  name: string;
  span: TextSpan;
  arity: number;
  isAbstract: boolean;
  isStatic: boolean;
  isPrivate: boolean;
  isOverride: boolean;
  paramTypes: TypeRef[];
  listenedEvents: TypeRef[];
}

export interface TypeDecl {
  kind: TypeDeclKind;
  name: string;
  qualifiedName: string;
  span: TextSpan;
  /** For Rust `impl Trait for Target`, Target's name */
  implTarget?: string;
  supers: SuperTypeRef[];
  methods: MethodDecl[];
  isTopLevel: boolean;
}

export interface EventPublishCall {
  eventType: TypeRef;
  callMethod: string;
  containerName: string;
  enclosingMethod: string;
  span: TextSpan;
}

export interface JavaSqlCall {
  statementRef: string;
  namespace?: string;
  statementId: string;
  containerName: string;
  enclosingMethod: string;
  span: TextSpan;
}

export interface XmlMapperStatement {
  id: string;
  tag: "select" | "insert" | "update" | "delete" | "statement" | "procedure";
  span: TextSpan;
}

export interface XmlMapperSymbol {
  id: string;
  kind: "fragment" | "resultMap" | "parameterMap";
  span: TextSpan;
}

export interface XmlMapperRef {
  targetNamespace: string;
  targetId: string;
  kind: "fragment" | "resultMap" | "parameterMap";
  span: TextSpan;
}

export interface XmlMapperData {
  dialect: "mybatis" | "ibatis";
  namespace: string;
  namespaceFullSpan: TextSpan;
  namespaceSimpleSpan: TextSpan;
  statements: XmlMapperStatement[];
  symbols: XmlMapperSymbol[];
  refs: XmlMapperRef[];
}

export type NavLanguage = "java" | "kotlin" | "typescript" | "rust" | "xml" | "other";

export interface FileNavData {
  file: string;
  language: NavLanguage;
  packageName: string;
  imports: Record<string, string>;
  wildcardImports: string[];
  types: TypeDecl[];
  eventPublishes: EventPublishCall[];
  sqlCalls: JavaSqlCall[];
  xmlMapper?: XmlMapperData;
}

export class LineOffsetIndex {
  private readonly lineStarts: number[];

  constructor(text: string) {
    const starts = [0];
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) starts.push(i + 1);
    }
    this.lineStarts = starts;
  }

  span(start: number, end: number): TextSpan {
    const s = this.position(start);
    const e = this.position(Math.max(start, end));
    return {
      line: s.line,
      startCol: s.col,
      endCol: e.line === s.line ? e.col : s.col + Math.max(1, end - start),
    };
  }

  position(offset: number): { line: number; col: number } {
    const clamped = Math.max(0, offset);
    let lo = 0;
    let hi = this.lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.lineStarts[mid] <= clamped) lo = mid;
      else hi = mid - 1;
    }
    return { line: lo, col: clamped - this.lineStarts[lo] };
  }
}

interface Token {
  kind: "ident" | "string" | "punct" | "number";
  value: string;
  start: number;
  end: number;
}

function isIdentStart(ch: number): boolean {
  return (
    (ch >= 65 && ch <= 90) ||
    (ch >= 97 && ch <= 122) ||
    ch === 95 ||
    ch === 36 ||
    ch > 127
  );
}

function isIdentPart(ch: number): boolean {
  return isIdentStart(ch) || (ch >= 48 && ch <= 57);
}

function isDigit(ch: number): boolean {
  return ch >= 48 && ch <= 57;
}

function isWhitespace(ch: number): boolean {
  return ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12;
}

/**
 * Bounded C-family lexer suitable for Java, Kotlin, TypeScript, and Rust.
 * Skips line/block comments and preserves strings as single tokens.
 */
function lexCFamily(
  text: string,
  opts: { allowBacktick?: boolean; allowTripleQuote?: boolean; rustLifetimes?: boolean } = {},
): Token[] {
  const tokens: Token[] = [];
  const len = text.length;
  let i = 0;

  while (i < len) {
    const ch = text.charCodeAt(i);
    if (isWhitespace(ch)) {
      i++;
      continue;
    }
    // Line comment //
    if (ch === 47 && i + 1 < len && text.charCodeAt(i + 1) === 47) {
      const nl = text.indexOf("\n", i + 2);
      i = nl === -1 ? len : nl + 1;
      continue;
    }
    // Block comment /* ... */ (supports nested comments for Rust/Kotlin)
    if (ch === 47 && i + 1 < len && text.charCodeAt(i + 1) === 42) {
      if (opts.rustLifetimes) {
        let depth = 1;
        i += 2;
        while (i < len && depth > 0) {
          if (text.charCodeAt(i) === 47 && i + 1 < len && text.charCodeAt(i + 1) === 42) {
            depth++;
            i += 2;
          } else if (text.charCodeAt(i) === 42 && i + 1 < len && text.charCodeAt(i + 1) === 47) {
            depth--;
            i += 2;
          } else {
            i++;
          }
        }
      } else {
        const end = text.indexOf("*/", i + 2);
        i = end === -1 ? len : end + 2;
      }
      continue;
    }

    const start = i;
    // Triple-quoted string """...""" (Java text block / Kotlin raw string)
    if (
      opts.allowTripleQuote &&
      ch === 34 &&
      i + 2 < len &&
      text.charCodeAt(i + 1) === 34 &&
      text.charCodeAt(i + 2) === 34
    ) {
      i += 3;
      while (i < len) {
        if (
          text.charCodeAt(i) === 34 &&
          i + 2 < len &&
          text.charCodeAt(i + 1) === 34 &&
          text.charCodeAt(i + 2) === 34
        ) {
          i += 3;
          break;
        }
        if (text.charCodeAt(i) === 92) i += 2;
        else i++;
      }
      tokens.push({ kind: "string", value: text.slice(start, i), start, end: i });
      if (tokens.length >= MAX_TOKENS) break;
      continue;
    }

    // Rust raw strings r#"..."# / br#"..."#
    if (opts.rustLifetimes && (ch === 114 || ch === 98)) {
      let probe = ch === 98 && i + 1 < len && text.charCodeAt(i + 1) === 114 ? i + 2 : ch === 114 ? i + 1 : -1;
      if (probe !== -1) {
        let hashes = 0;
        while (probe < len && text.charCodeAt(probe) === 35) {
          hashes++;
          probe++;
        }
        if (probe < len && text.charCodeAt(probe) === 34) {
          probe++;
          const closing = '"' + "#".repeat(hashes);
          const closeIdx = text.indexOf(closing, probe);
          i = closeIdx === -1 ? len : closeIdx + closing.length;
          tokens.push({ kind: "string", value: text.slice(start, i), start, end: i });
          if (tokens.length >= MAX_TOKENS) break;
          continue;
        }
      }
    }

    // Rust lifetimes `'a` vs char literal `'x'` / `'\n'`
    if (opts.rustLifetimes && ch === 39) {
      // Check if char literal: `'x'` or `'\...'`
      if (i + 2 < len && text.charCodeAt(i + 1) !== 92 && text.charCodeAt(i + 2) === 39) {
        i += 3;
        tokens.push({ kind: "string", value: text.slice(start, i), start, end: i });
      } else if (i + 1 < len && text.charCodeAt(i + 1) === 92) {
        i += 2;
        while (i < len && text.charCodeAt(i) !== 39 && text.charCodeAt(i) !== 10) i++;
        if (i < len && text.charCodeAt(i) === 39) i++;
        tokens.push({ kind: "string", value: text.slice(start, i), start, end: i });
      } else {
        // Lifetime token `'a` or `'_`
        i++;
        while (i < len && isIdentPart(text.charCodeAt(i))) i++;
        tokens.push({ kind: "punct", value: text.slice(start, i), start, end: i });
      }
      if (tokens.length >= MAX_TOKENS) break;
      continue;
    }

    // String / char / template literal
    if (ch === 34 || ch === 39 || (opts.allowBacktick && ch === 96)) {
      const quote = ch;
      i++;
      while (i < len) {
        const c = text.charCodeAt(i);
        if (c === 92) {
          i += 2;
          continue;
        }
        i++;
        if (c === quote) break;
        if (c === 10 && quote !== 96) break; // unclosed line string
      }
      tokens.push({ kind: "string", value: text.slice(start, i), start, end: i });
      if (tokens.length >= MAX_TOKENS) break;
      continue;
    }

    // Identifier
    if (isIdentStart(ch)) {
      i++;
      while (i < len && isIdentPart(text.charCodeAt(i))) i++;
      tokens.push({ kind: "ident", value: text.slice(start, i), start, end: i });
      if (tokens.length >= MAX_TOKENS) break;
      continue;
    }

    // Number
    if (isDigit(ch)) {
      i++;
      while (i < len && (isIdentPart(text.charCodeAt(i)) || text.charCodeAt(i) === 46)) i++;
      tokens.push({ kind: "number", value: text.slice(start, i), start, end: i });
      if (tokens.length >= MAX_TOKENS) break;
      continue;
    }

    // Punctuation (handle `::` for Rust/Java method ref)
    if (ch === 58 && i + 1 < len && text.charCodeAt(i + 1) === 58) {
      i += 2;
      tokens.push({ kind: "punct", value: "::", start, end: i });
    } else if (ch === 45 && i + 1 < len && text.charCodeAt(i + 1) === 62) {
      i += 2;
      tokens.push({ kind: "punct", value: "->", start, end: i });
    } else if (ch === 61 && i + 1 < len && text.charCodeAt(i + 1) === 62) {
      i += 2;
      tokens.push({ kind: "punct", value: "=>", start, end: i });
    } else {
      i++;
      tokens.push({ kind: "punct", value: text.slice(start, i), start, end: i });
    }
    if (tokens.length >= MAX_TOKENS) break;
  }

  return tokens;
}

/** Build matching-bracket index map for `{ }`, `( )`, `[ ]`. Tolerates unclosed brackets. */
function buildBracketPairs(tokens: readonly Token[]): Int32Array {
  const pairs = new Int32Array(tokens.length).fill(-1);
  const stack: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const v = tokens[i].value;
    if (v === "{" || v === "(" || v === "[") {
      stack.push(i);
    } else if (v === "}" || v === ")" || v === "]") {
      const want = v === "}" ? "{" : v === ")" ? "(" : "[";
      for (let s = stack.length - 1; s >= 0; s--) {
        if (tokens[stack[s]].value === want) {
          const open = stack[s];
          stack.length = s;
          pairs[open] = i;
          pairs[i] = open;
          break;
        }
      }
    }
  }
  return pairs;
}

function unquoteString(raw: string): string | undefined {
  if (raw.length < 2) return undefined;
  if (raw.startsWith('"""') && raw.endsWith('"""') && raw.length >= 6) {
    return raw.slice(3, -3).trim();
  }
  const first = raw[0];
  const last = raw[raw.length - 1];
  if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
    return raw.slice(1, -1).replace(/\\(.)/g, "$1");
  }
  return undefined;
}

function simpleNameOf(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot !== -1) return name.slice(dot + 1);
  const colons = name.lastIndexOf("::");
  if (colons !== -1) return name.slice(colons + 2);
  return name;
}

function makeTypeRef(
  rawName: string,
  packageName: string,
  imports: Record<string, string>,
): TypeRef {
  const clean = rawName.trim();
  const simple = simpleNameOf(clean);
  if (clean.includes(".")) {
    return { rawName: clean, qualifiedName: clean, simpleName: simple };
  }
  if (imports[clean]) {
    return { rawName: clean, qualifiedName: imports[clean], simpleName: simple };
  }
  if (packageName) {
    return { rawName: clean, qualifiedName: `${packageName}.${clean}`, simpleName: simple };
  }
  return { rawName: clean, qualifiedName: clean, simpleName: simple };
}

/** Skip `<...>` generic arguments starting at tokens[i] === "<". Returns index AFTER matching `>`. */
function skipAngle(tokens: readonly Token[], start: number, limit: number): number {
  if (start >= limit || tokens[start].value !== "<") return start;
  let depth = 0;
  for (let i = start; i < limit; i++) {
    const v = tokens[i].value;
    if (v === "<") depth++;
    else if (v === ">") {
      depth--;
      if (depth === 0) return i + 1;
    } else if (v === ";" || v === "{" || v === "}") {
      // Not a generic argument list (likely a `<` comparison)
      return start;
    }
  }
  return start;
}

// ============================================================================
// Java Parser (Types, Inheritance, Methods, Event Listeners/Publishers, iBatis/MyBatis Calls)
// ============================================================================

const JAVA_EVENT_LISTENER_ANNOTATIONS = new Set([
  "EventListener",
  "TransactionalEventListener",
  "Subscribe",
  "EventHandler",
  "DomainEventHandler",
  "DomainEventListener",
  "AsyncEventListener",
  "EventSubscriber",
  "SubscribeEvent",
]);

const JAVA_PARAM_EVENT_ANNOTATIONS = new Set(["Observes", "ObservesAsync"]);

const JAVA_EVENT_LISTENER_INTERFACES = new Set([
  "ApplicationListener",
  "DomainEventListener",
  "EventListener",
  "EventHandler",
  "DomainEventHandler",
  "SmartApplicationListener",
]);

const JAVA_EVENT_PUBLISH_METHODS = new Set([
  "publishEvent",
  "publishDomainEvent",
  "publish",
  "post",
  "fire",
  "fireAsync",
  "fireEvent",
  "emit",
  "emitEvent",
  "dispatch",
  "dispatchEvent",
  "registerEvent",
  "notifyEvent",
  "sendEvent",
  "raise",
  "triggerEvent",
]);

const JAVA_IBATIS_SPECIFIC_METHODS = new Set([
  "queryForObject",
  "queryForList",
  "queryForMap",
  "queryForPaginatedList",
  "queryWithRowHandler",
  "selectOne",
  "selectList",
  "selectMap",
  "selectCursor",
]);

const JAVA_SQL_GENERIC_METHODS = new Set(["select", "insert", "update", "delete"]);

const JAVA_PRIMITIVES_AND_IGNORED_TYPES = new Set([
  "void",
  "boolean",
  "byte",
  "short",
  "int",
  "long",
  "float",
  "double",
  "char",
  "Object",
  "String",
  "Integer",
  "Long",
  "Boolean",
  "Double",
  "Float",
  "List",
  "Map",
  "Set",
  "Collection",
  "Optional",
  "Class",
  "Throwable",
  "Exception",
]);

const JAVA_NON_TYPE_KEYWORDS = new Set([
  "return",
  "throw",
  "new",
  "if",
  "else",
  "for",
  "while",
  "do",
  "switch",
  "case",
  "default",
  "try",
  "catch",
  "finally",
  "synchronized",
  "assert",
  "break",
  "continue",
  "yield",
  "instanceof",
  "super",
  "this",
  "null",
  "true",
  "false",
  "package",
  "import",
  "class",
  "interface",
  "enum",
  "record",
  "extends",
  "implements",
  "throws",
  "public",
  "protected",
  "private",
  "static",
  "final",
  "abstract",
  "native",
  "strictfp",
  "transient",
  "volatile",
  "sealed",
  "non",
  "permits",
]);

interface ParsedAnnotation {
  simpleName: string;
  classArgs: string[];
}

function parseJavaAnnotation(
  tokens: readonly Token[],
  pairs: Int32Array,
  atIndex: number,
  limit: number,
): { ann: ParsedAnnotation; next: number } {
  let i = atIndex + 1;
  let name = "";
  while (i < limit && tokens[i].kind === "ident") {
    name = tokens[i].value;
    i++;
    if (i < limit && tokens[i].value === ".") i++;
    else break;
  }
  const classArgs: string[] = [];
  if (i < limit && tokens[i].value === "(") {
    const close = pairs[i];
    const end = close !== -1 && close < limit ? close : limit;
    // Extract any `Foo.class` or `pkg.Foo.class` inside annotation args
    for (let k = i + 1; k + 1 < end; k++) {
      if (tokens[k].value === "." && tokens[k + 1].value === "class") {
        let start = k - 1;
        if (start > i && tokens[start].kind === "ident") {
          let dotted = tokens[start].value;
          while (start - 2 > i && tokens[start - 1].value === "." && tokens[start - 2].kind === "ident") {
            start -= 2;
            dotted = `${tokens[start].value}.${dotted}`;
          }
          classArgs.push(dotted);
        }
      }
    }
    i = close !== -1 && close < limit ? close + 1 : end;
  }
  return { ann: { simpleName: name, classArgs }, next: i };
}

function parseJavaDottedType(
  tokens: readonly Token[],
  start: number,
  limit: number,
  packageName: string,
  imports: Record<string, string>,
): { ref: TypeRef; typeArgs: TypeRef[]; next: number } | undefined {
  let i = start;
  if (i >= limit || tokens[i].kind !== "ident") return undefined;
  let raw = tokens[i].value;
  i++;
  while (i + 1 < limit && tokens[i].value === "." && tokens[i + 1].kind === "ident") {
    raw += "." + tokens[i + 1].value;
    i += 2;
  }
  const typeArgs: TypeRef[] = [];
  if (i < limit && tokens[i].value === "<") {
    const afterAngle = skipAngle(tokens, i, limit);
    if (afterAngle > i) {
      // Extract top-level generic type arguments
      let k = i + 1;
      let depth = 0;
      let argTokens: string[] = [];
      const flush = () => {
        const joined = argTokens.join("");
        argTokens = [];
        if (joined && joined !== "?" && !JAVA_NON_TYPE_KEYWORDS.has(joined)) {
          typeArgs.push(makeTypeRef(joined, packageName, imports));
        }
      };
      while (k < afterAngle - 1) {
        const v = tokens[k].value;
        if (v === "<") {
          depth++;
        } else if (v === ">") {
          depth--;
        } else if (depth === 0 && v === ",") {
          flush();
        } else if (depth === 0) {
          if (v === "extends" || v === "super" || v === "?") {
            argTokens = [];
          } else if (tokens[k].kind === "ident" || v === ".") {
            argTokens.push(v);
          }
        }
        k++;
      }
      flush();
      i = afterAngle;
    }
  }
  // Skip array brackets `[]`
  while (i + 1 < limit && tokens[i].value === "[" && tokens[i + 1].value === "]") {
    i += 2;
  }
  return { ref: makeTypeRef(raw, packageName, imports), typeArgs, next: i };
}

interface ParsedParam {
  typeRef: TypeRef;
  varName?: string;
  hasObserves: boolean;
}

function parseJavaParams(
  tokens: readonly Token[],
  pairs: Int32Array,
  openParen: number,
  closeParen: number,
  packageName: string,
  imports: Record<string, string>,
): ParsedParam[] {
  const params: ParsedParam[] = [];
  if (closeParen <= openParen + 1) return params;

  // Split top-level comma-separated parameters
  const segments: Array<[number, number]> = [];
  let segStart = openParen + 1;
  let angleDepth = 0;
  let i = openParen + 1;
  while (i < closeParen) {
    const v = tokens[i].value;
    if (v === "(" || v === "[" || v === "{") {
      const c = pairs[i];
      if (c !== -1 && c < closeParen) {
        i = c + 1;
        continue;
      }
    } else if (v === "<") {
      angleDepth++;
    } else if (v === ">") {
      if (angleDepth > 0) angleDepth--;
    } else if (v === "," && angleDepth === 0) {
      segments.push([segStart, i]);
      segStart = i + 1;
    }
    i++;
  }
  if (segStart < closeParen) segments.push([segStart, closeParen]);

  for (const [s, e] of segments) {
    let k = s;
    let hasObserves = false;
    while (k < e) {
      if (tokens[k].value === "@") {
        const res = parseJavaAnnotation(tokens, pairs, k, e);
        if (JAVA_PARAM_EVENT_ANNOTATIONS.has(res.ann.simpleName)) hasObserves = true;
        k = res.next;
      } else if (tokens[k].value === "final") {
        k++;
      } else {
        break;
      }
    }
    const parsedType = parseJavaDottedType(tokens, k, e, packageName, imports);
    if (!parsedType) continue;
    k = parsedType.next;
    // Skip varargs `...`
    while (k < e && tokens[k].value === ".") k++;
    const varName = k < e && tokens[k].kind === "ident" ? tokens[k].value : undefined;
    params.push({ typeRef: parsedType.ref, varName, hasObserves });
  }

  return params;
}

function parseJavaSupers(
  tokens: readonly Token[],
  start: number,
  end: number,
  packageName: string,
  imports: Record<string, string>,
): SuperTypeRef[] {
  const supers: SuperTypeRef[] = [];
  let i = start;
  let relation: "extends" | "implements" | undefined;
  while (i < end) {
    const v = tokens[i].value;
    if (v === "<") {
      const next = skipAngle(tokens, i, end);
      i = next > i ? next : i + 1;
      continue;
    }
    if (v === "extends") {
      relation = "extends";
      i++;
      continue;
    }
    if (v === "implements") {
      relation = "implements";
      i++;
      continue;
    }
    if (v === "permits") {
      break;
    }
    if (relation && tokens[i].kind === "ident") {
      const parsed = parseJavaDottedType(tokens, i, end, packageName, imports);
      if (parsed) {
        supers.push({ ...parsed.ref, relation, typeArgs: parsed.typeArgs });
        i = parsed.next;
        continue;
      }
    }
    i++;
  }
  return supers;
}

function resolveJavaStringExpr(
  tokens: readonly Token[],
  start: number,
  end: number,
  constants: Map<string, string>,
): string | undefined {
  if (start >= end) return undefined;
  let result = "";
  let parts = 0;
  let i = start;
  while (i < end) {
    const t = tokens[i];
    if (t.kind === "string") {
      const val = unquoteString(t.value);
      if (val === undefined) return undefined;
      result += val;
      parts++;
      i++;
    } else if (t.kind === "ident") {
      // Handle `ClassName.CONST` or `CONST`
      let key = t.value;
      if (i + 2 < end && tokens[i + 1].value === "." && tokens[i + 2].kind === "ident") {
        key = tokens[i + 2].value;
        i += 3;
      } else {
        i++;
      }
      const val = constants.get(key);
      if (val === undefined) return undefined;
      result += val;
      parts++;
    } else if (t.value === "+") {
      i++;
    } else {
      return undefined;
    }
  }
  return parts > 0 && result.length > 0 ? result : undefined;
}

function scanJavaMethodBody(
  tokens: readonly Token[],
  pairs: Int32Array,
  bodyOpen: number,
  bodyClose: number,
  lineIndex: LineOffsetIndex,
  packageName: string,
  imports: Record<string, string>,
  containerName: string,
  methodName: string,
  paramVarTypes: Map<string, TypeRef>,
  fieldTypes: Map<string, TypeRef>,
  methodReturnTypes: Map<string, TypeRef>,
  stringConstants: Map<string, string>,
  outPublishes: EventPublishCall[],
  outSqlCalls: JavaSqlCall[],
): void {
  const localVarTypes = new Map<string, TypeRef>(paramVarTypes);

  let i = bodyOpen + 1;
  while (i < bodyClose) {
    const t = tokens[i];

    // Lightweight local variable type tracking:
    // 1. `var x = new OrderEvent(...)` / `var x = OrderEvent.builder()...`
    if (t.kind === "ident" && t.value === "var" && i + 3 < bodyClose && tokens[i + 1].kind === "ident" && tokens[i + 2].value === "=") {
      const varName = tokens[i + 1].value;
      const rhsType = inferJavaExprType(
        tokens,
        pairs,
        i + 3,
        bodyClose,
        packageName,
        imports,
        localVarTypes,
        fieldTypes,
        methodReturnTypes,
      );
      if (rhsType) localVarTypes.set(varName, rhsType);
      i += 3;
      continue;
    }

    // 2. `TypeName varName = ...`, `TypeName<T> varName;`, or enhanced-for `for (TypeName varName : ...)`
    if (
      t.kind === "ident" &&
      !JAVA_NON_TYPE_KEYWORDS.has(t.value) &&
      t.value.charCodeAt(0) >= 65 &&
      t.value.charCodeAt(0) <= 90 &&
      (i === bodyOpen + 1 ||
        tokens[i - 1].value === ";" ||
        tokens[i - 1].value === "{" ||
        tokens[i - 1].value === "}" ||
        tokens[i - 1].value === "(" ||
        tokens[i - 1].value === "final")
    ) {
      const parsed = parseJavaDottedType(tokens, i, bodyClose, packageName, imports);
      if (
        parsed &&
        parsed.next < bodyClose &&
        tokens[parsed.next].kind === "ident" &&
        !JAVA_NON_TYPE_KEYWORDS.has(tokens[parsed.next].value) &&
        parsed.next + 1 < bodyClose &&
        (tokens[parsed.next + 1].value === "=" ||
          tokens[parsed.next + 1].value === ";" ||
          tokens[parsed.next + 1].value === ":")
      ) {
        localVarTypes.set(tokens[parsed.next].value, parsed.ref);
      }
    }

    // 3. Method calls: `ident(`
    if (t.kind === "ident" && i + 1 < bodyClose && tokens[i + 1].value === "(") {
      const callName = t.value;
      const openParen = i + 1;
      const closeParen = pairs[openParen];
      if (closeParen === -1 || closeParen >= bodyClose) {
        i++;
        continue;
      }

      // First argument slice `[argStart, argEnd)`
      const argStart = openParen + 1;
      let argEnd = closeParen;
      let angleDepth = 0;
      for (let k = argStart; k < closeParen; k++) {
        const v = tokens[k].value;
        if (v === "(" || v === "[" || v === "{") {
          const c = pairs[k];
          if (c !== -1 && c < closeParen) {
            k = c;
            continue;
          }
        } else if (v === "<") angleDepth++;
        else if (v === ">" && angleDepth > 0) angleDepth--;
        else if (v === "," && angleDepth === 0) {
          argEnd = k;
          break;
        }
      }

      // A. Event Publish Call
      if (JAVA_EVENT_PUBLISH_METHODS.has(callName) && argStart < argEnd) {
        const eventType = inferJavaExprType(
          tokens,
          pairs,
          argStart,
          argEnd,
          packageName,
          imports,
          localVarTypes,
          fieldTypes,
          methodReturnTypes,
        );
        if (eventType && !JAVA_PRIMITIVES_AND_IGNORED_TYPES.has(eventType.simpleName)) {
          outPublishes.push({
            eventType,
            callMethod: callName,
            containerName,
            enclosingMethod: methodName,
            span: lineIndex.span(t.start, t.end),
          });
        }
      }

      // B. iBatis / MyBatis SQL Call
      if (
        (JAVA_IBATIS_SPECIFIC_METHODS.has(callName) || JAVA_SQL_GENERIC_METHODS.has(callName)) &&
        argStart < argEnd
      ) {
        let statementRef = resolveJavaStringExpr(tokens, argStart, argEnd, stringConstants);
        // Handle helper call like `getStatementName("selectById")`
        if (
          !statementRef &&
          argEnd - argStart >= 3 &&
          tokens[argStart].kind === "ident" &&
          /statement/i.test(tokens[argStart].value) &&
          tokens[argStart + 1].value === "("
        ) {
          const innerClose = pairs[argStart + 1];
          if (innerClose !== -1 && innerClose < argEnd) {
            const innerStr = resolveJavaStringExpr(tokens, argStart + 2, innerClose, stringConstants);
            if (innerStr) {
              const ns = stringConstants.get("NAMESPACE") || stringConstants.get("SQL_NAMESPACE");
              statementRef = ns
                ? ns.endsWith(".")
                  ? `${ns}${innerStr}`
                  : `${ns}.${innerStr}`
                : innerStr;
            }
          }
        }

        if (statementRef && !/\s/.test(statementRef)) {
          // For generic names (`insert`, `update`, `delete`, `select`), check receiver or dotted statement ref
          let accept = JAVA_IBATIS_SPECIFIC_METHODS.has(callName) || statementRef.includes(".");
          if (!accept && i >= 2 && tokens[i - 1].value === ".") {
            // Check receiver chain before `.`
            const recvStart = Math.max(bodyOpen + 1, i - 6);
            const recvText = tokens
              .slice(recvStart, i - 1)
              .map((tk) => tk.value)
              .join("");
            if (/sqlMap|sqlSession|ibatis|mybatis|daoTemplate/i.test(recvText)) {
              accept = true;
            }
          }
          if (accept) {
            const dot = statementRef.lastIndexOf(".");
            const namespace = dot !== -1 ? statementRef.slice(0, dot) : undefined;
            const statementId = dot !== -1 ? statementRef.slice(dot + 1) : statementRef;
            if (statementId) {
              // Anchor on the string literal if direct, otherwise on the call identifier
              const anchorStart = tokens[argStart].kind === "string" ? tokens[argStart].start + 1 : t.start;
              const anchorEnd =
                tokens[argStart].kind === "string" && tokens[argStart].end > tokens[argStart].start + 2
                  ? tokens[argStart].end - 1
                  : t.end;
              outSqlCalls.push({
                statementRef,
                namespace,
                statementId,
                containerName,
                enclosingMethod: methodName,
                span: lineIndex.span(anchorStart, anchorEnd),
              });
            }
          }
        }
      }
    }

    i++;
  }
}

function inferJavaExprType(
  tokens: readonly Token[],
  pairs: Int32Array,
  start: number,
  end: number,
  packageName: string,
  imports: Record<string, string>,
  localVarTypes: Map<string, TypeRef>,
  fieldTypes: Map<string, TypeRef>,
  methodReturnTypes: Map<string, TypeRef>,
): TypeRef | undefined {
  let i = start;
  // Unwrap leading parentheses `((OrderEvent) obj)` or `(new OrderEvent())`
  while (i < end && tokens[i].value === "(") {
    const close = pairs[i];
    if (close === -1 || close >= end) break;
    // Check cast `(TypeName) expr`
    if (close > i + 1 && close + 1 < end && tokens[i + 1].kind === "ident") {
      const castType = parseJavaDottedType(tokens, i + 1, close, packageName, imports);
      if (castType && castType.next === close && castType.ref.simpleName.charCodeAt(0) <= 90) {
        return castType.ref;
      }
    }
    i++;
  }
  if (i >= end) return undefined;

  // 1. `new OrderCreatedEvent(...)` or `new pkg.OrderCreatedEvent<T>(...)`
  if (tokens[i].value === "new") {
    const parsed = parseJavaDottedType(tokens, i + 1, end, packageName, imports);
    return parsed?.ref;
  }

  // 2. `this.field`
  if (tokens[i].value === "this" && i + 2 < end && tokens[i + 1].value === "." && tokens[i + 2].kind === "ident") {
    return fieldTypes.get(tokens[i + 2].value);
  }

  // 3. Static factory / builder: `OrderCreatedEvent.of(...)` / `OrderCreatedEvent.builder()...build()`
  if (tokens[i].kind === "ident") {
    const first = tokens[i].value;
    if (
      first.charCodeAt(0) >= 65 &&
      first.charCodeAt(0) <= 90 &&
      !JAVA_NON_TYPE_KEYWORDS.has(first) &&
      i + 2 < end &&
      tokens[i + 1].value === "."
    ) {
      // Could be `pkg.OrderEvent.of(...)` or `OrderEvent.builder()...`
      let dotted = first;
      let k = i + 2;
      while (k < end && tokens[k].kind === "ident" && tokens[k].value.charCodeAt(0) <= 90) {
        dotted += "." + tokens[k].value;
        if (k + 2 < end && tokens[k + 1].value === ".") k += 2;
        else break;
      }
      return makeTypeRef(dotted, packageName, imports);
    }

    // 4. Local variable / parameter / field
    if (i + 1 >= end || tokens[i + 1].value === "," || tokens[i + 1].value === ")") {
      return localVarTypes.get(first) || fieldTypes.get(first);
    }

    // 5. Kotlin constructor call `OrderCreatedEvent(...)` or same-class helper `buildEvent(...)`
    if (i + 1 < end && tokens[i + 1].value === "(") {
      if (first.charCodeAt(0) >= 65 && first.charCodeAt(0) <= 90 && !JAVA_NON_TYPE_KEYWORDS.has(first)) {
        return makeTypeRef(first, packageName, imports);
      }
      return methodReturnTypes.get(first);
    }
  }

  return undefined;
}

export function parseJavaNav(file: string, text: string): FileNavData {
  const empty: FileNavData = {
    file,
    language: "java",
    packageName: "",
    imports: {},
    wildcardImports: [],
    types: [],
    eventPublishes: [],
    sqlCalls: [],
  };
  if (text.length > MAX_NAV_FILE_BYTES) return empty;

  const tokens = lexCFamily(text, { allowTripleQuote: true });
  const pairs = buildBracketPairs(tokens);
  const lineIndex = new LineOffsetIndex(text);

  let packageName = "";
  const imports: Record<string, string> = {};
  const wildcardImports: string[] = [];
  const types: TypeDecl[] = [];
  const eventPublishes: EventPublishCall[] = [];
  const sqlCalls: JavaSqlCall[] = [];

  const parseTypeBody = (
    kind: TypeDeclKind,
    nameToken: Token,
    qualifiedName: string,
    supers: SuperTypeRef[],
    bodyOpen: number,
    bodyClose: number,
    isTopLevel: boolean,
  ): void => {
    const methods: MethodDecl[] = [];
    const fieldTypes = new Map<string, TypeRef>();
    const methodReturnTypes = new Map<string, TypeRef>();
    const stringConstants = new Map<string, string>();
    const methodBodiesToScan: Array<{
      name: string;
      open: number;
      close: number;
      paramVarTypes: Map<string, TypeRef>;
    }> = [];

    // Check if class implements an EventListener interface like `ApplicationListener<OrderCreatedEvent>`
    const interfaceEventTypes: TypeRef[] = [];
    for (const sup of supers) {
      if (JAVA_EVENT_LISTENER_INTERFACES.has(sup.simpleName) && sup.typeArgs.length > 0) {
        interfaceEventTypes.push(...sup.typeArgs);
      }
    }

    let i = bodyOpen + 1;
    // For enum declarations, skip enum constant list up to first `;` at top level of enum body
    if (kind === "enum") {
      while (i < bodyClose) {
        const v = tokens[i].value;
        if (v === ";") {
          i++;
          break;
        }
        if (v === "{" || v === "(" || v === "[") {
          const c = pairs[i];
          if (c !== -1 && c < bodyClose) {
            i = c + 1;
            continue;
          }
        }
        i++;
      }
    }

    let annotations: ParsedAnnotation[] = [];
    let modifiers = new Set<string>();
    let memberStart = i;

    const resetMember = (nextIndex: number) => {
      annotations = [];
      modifiers = new Set<string>();
      memberStart = nextIndex;
    };

    while (i < bodyClose) {
      const t = tokens[i];
      const v = t.value;

      if (v === "@") {
        // Distinguish `@interface` from annotation `@Foo`
        if (i + 1 < bodyClose && tokens[i + 1].value === "interface") {
          i += 2;
          if (i < bodyClose && tokens[i].kind === "ident") i++;
          while (i < bodyClose && tokens[i].value !== "{") i++;
          if (i < bodyClose && tokens[i].value === "{") {
            const c = pairs[i];
            i = c !== -1 && c < bodyClose ? c + 1 : bodyClose;
          }
          resetMember(i);
          continue;
        }
        const res = parseJavaAnnotation(tokens, pairs, i, bodyClose);
        annotations.push(res.ann);
        i = res.next;
        continue;
      }

      if (
        v === "public" ||
        v === "protected" ||
        v === "private" ||
        v === "static" ||
        v === "final" ||
        v === "abstract" ||
        v === "default" ||
        v === "synchronized" ||
        v === "native" ||
        v === "strictfp" ||
        v === "transient" ||
        v === "volatile" ||
        v === "sealed"
      ) {
        modifiers.add(v);
        i++;
        continue;
      }

      // Nested type declaration
      if (v === "class" || v === "interface" || v === "enum" || v === "record") {
        const nestedName = i + 1 < bodyClose && tokens[i + 1].kind === "ident" ? tokens[i + 1] : undefined;
        if (nestedName) {
          let headerCursor = i + 2;
          // Skip record header `record Foo(int a)`
          if (v === "record" && headerCursor < bodyClose && tokens[headerCursor].value === "<") {
            const after = skipAngle(tokens, headerCursor, bodyClose);
            if (after > headerCursor) headerCursor = after;
          }
          if (v === "record" && headerCursor < bodyClose && tokens[headerCursor].value === "(") {
            const c = pairs[headerCursor];
            if (c !== -1 && c < bodyClose) headerCursor = c + 1;
          }
          let braceIdx = headerCursor;
          while (braceIdx < bodyClose && tokens[braceIdx].value !== "{") {
            if (tokens[braceIdx].value === "(" || tokens[braceIdx].value === "[") {
              const c = pairs[braceIdx];
              if (c !== -1 && c < bodyClose) {
                braceIdx = c + 1;
                continue;
              }
            }
            braceIdx++;
          }
          if (braceIdx < bodyClose && tokens[braceIdx].value === "{") {
            const nestedClose = pairs[braceIdx];
            if (nestedClose !== -1 && nestedClose < bodyClose) {
              const nestedKind: TypeDeclKind =
                v === "interface"
                  ? "interface"
                  : v === "enum"
                    ? "enum"
                    : v === "record"
                      ? "record"
                      : modifiers.has("abstract")
                        ? "abstract_class"
                        : "class";
              const nestedSupers = parseJavaSupers(tokens, headerCursor, braceIdx, packageName, imports);
              parseTypeBody(
                nestedKind,
                nestedName,
                `${qualifiedName}.${nestedName.value}`,
                nestedSupers,
                braceIdx,
                nestedClose,
                false,
              );
              i = nestedClose + 1;
              resetMember(i);
              continue;
            }
          }
        }
      }

      // Skip standalone initializer block `{ ... }`
      if (v === "{") {
        const c = pairs[i];
        i = c !== -1 && c < bodyClose ? c + 1 : bodyClose;
        resetMember(i);
        continue;
      }

      if (v === ";") {
        i++;
        resetMember(i);
        continue;
      }

      // Field or method starting from a type (or generic `<T>` method return type, or constructor)
      // Skip method-level type parameters `<T extends Foo>`
      if (v === "<") {
        const after = skipAngle(tokens, i, bodyClose);
        if (after > i) {
          i = after;
          continue;
        }
      }

      // Check for constructor `ClassName(...)`
      if (t.kind === "ident" && t.value === nameToken.value && i + 1 < bodyClose && tokens[i + 1].value === "(") {
        const closeParen = pairs[i + 1];
        if (closeParen !== -1 && closeParen < bodyClose) {
          let k = closeParen + 1;
          while (k < bodyClose && tokens[k].value !== "{" && tokens[k].value !== ";") k++;
          if (k < bodyClose && tokens[k].value === "{") {
            const c = pairs[k];
            if (c !== -1 && c < bodyClose) {
              const params = parseJavaParams(tokens, pairs, i + 1, closeParen, packageName, imports);
              const paramMap = new Map<string, TypeRef>();
              for (const p of params) {
                if (p.varName) paramMap.set(p.varName, p.typeRef);
              }
              methodBodiesToScan.push({ name: "<init>", open: k, close: c, paramVarTypes: paramMap });
              i = c + 1;
              resetMember(i);
              continue;
            }
          }
        }
      }

      // Try parsing return/field type + member name
      if (t.kind === "ident" && !JAVA_NON_TYPE_KEYWORDS.has(t.value)) {
        const parsedType = parseJavaDottedType(tokens, i, bodyClose, packageName, imports);
        if (parsedType && parsedType.next < bodyClose && tokens[parsedType.next].kind === "ident") {
          const memberNameTok = tokens[parsedType.next];
          const afterName = parsedType.next + 1;

          // Case 1: Method declaration `ReturnType methodName(...)`
          if (afterName < bodyClose && tokens[afterName].value === "(") {
            const closeParen = pairs[afterName];
            if (closeParen !== -1 && closeParen < bodyClose) {
              const params = parseJavaParams(tokens, pairs, afterName, closeParen, packageName, imports);
              const paramTypes = params.map((p) => p.typeRef);
              const paramMap = new Map<string, TypeRef>();
              for (const p of params) {
                if (p.varName) paramMap.set(p.varName, p.typeRef);
              }

              // Collect event types listened by this method
              const listenedEvents: TypeRef[] = [];
              let hasListenerAnn = false;
              let isOverride = false;
              for (const ann of annotations) {
                if (ann.simpleName === "Override") isOverride = true;
                if (JAVA_EVENT_LISTENER_ANNOTATIONS.has(ann.simpleName)) {
                  hasListenerAnn = true;
                  for (const cls of ann.classArgs) {
                    listenedEvents.push(makeTypeRef(cls, packageName, imports));
                  }
                }
              }
              for (const p of params) {
                if (p.hasObserves) listenedEvents.push(p.typeRef);
              }
              if (hasListenerAnn && listenedEvents.length === 0 && params.length > 0) {
                // Default Spring @EventListener / Guava @Subscribe: parameter type is the event type
                for (const p of params) {
                  if (!JAVA_PRIMITIVES_AND_IGNORED_TYPES.has(p.typeRef.simpleName)) {
                    listenedEvents.push(p.typeRef);
                  }
                }
              }
              if (interfaceEventTypes.length > 0 && params.length === 1) {
                const pSimple = params[0].typeRef.simpleName;
                if (
                  memberNameTok.value === "onApplicationEvent" ||
                  interfaceEventTypes.some((et) => et.simpleName === pSimple)
                ) {
                  listenedEvents.push(params[0].typeRef);
                }
              }

              // Find `{` body or `;` end (skip `throws ...`)
              let k = closeParen + 1;
              while (k < bodyClose && tokens[k].value !== "{" && tokens[k].value !== ";") {
                if (tokens[k].value === "(" || tokens[k].value === "[") {
                  const c = pairs[k];
                  if (c !== -1 && c < bodyClose) {
                    k = c + 1;
                    continue;
                  }
                }
                k++;
              }

              const isAbstract =
                modifiers.has("abstract") ||
                (kind === "interface" && !modifiers.has("default") && !modifiers.has("static") && tokens[k]?.value === ";");

              methods.push({
                name: memberNameTok.value,
                span: lineIndex.span(memberNameTok.start, memberNameTok.end),
                arity: params.length,
                isAbstract,
                isStatic: modifiers.has("static"),
                isPrivate: modifiers.has("private"),
                isOverride,
                paramTypes,
                listenedEvents,
              });
              methodReturnTypes.set(memberNameTok.value, parsedType.ref);

              if (k < bodyClose && tokens[k].value === "{") {
                const bodyEnd = pairs[k];
                if (bodyEnd !== -1 && bodyEnd < bodyClose) {
                  methodBodiesToScan.push({
                    name: memberNameTok.value,
                    open: k,
                    close: bodyEnd,
                    paramVarTypes: paramMap,
                  });
                  i = bodyEnd + 1;
                  resetMember(i);
                  continue;
                }
              }
              i = k < bodyClose ? k + 1 : bodyClose;
              resetMember(i);
              continue;
            }
          }

          // Case 2: Field declaration `Type fieldName [= expr];`
          if (
            afterName < bodyClose &&
            (tokens[afterName].value === ";" || tokens[afterName].value === "=" || tokens[afterName].value === ",")
          ) {
            fieldTypes.set(memberNameTok.value, parsedType.ref);
            let k = afterName;
            if (tokens[k].value === "=") {
              const exprStart = k + 1;
              while (k < bodyClose && tokens[k].value !== ";") {
                if (tokens[k].value === "{" || tokens[k].value === "(" || tokens[k].value === "[") {
                  const c = pairs[k];
                  if (c !== -1 && c < bodyClose) {
                    k = c + 1;
                    continue;
                  }
                }
                k++;
              }
              if (parsedType.ref.simpleName === "String") {
                const val = resolveJavaStringExpr(tokens, exprStart, k, stringConstants);
                if (val !== undefined) stringConstants.set(memberNameTok.value, val);
              }
            } else {
              while (k < bodyClose && tokens[k].value !== ";") k++;
            }
            i = k < bodyClose ? k + 1 : bodyClose;
            resetMember(i);
            continue;
          }
        }
      }

      // Avoid infinite loop if memberStart did not advance
      if (i < memberStart) i = memberStart;
      i++;
    }

    // Scan collected method bodies now that all fields, constants, and return types are known
    for (const mb of methodBodiesToScan) {
      scanJavaMethodBody(
        tokens,
        pairs,
        mb.open,
        mb.close,
        lineIndex,
        packageName,
        imports,
        nameToken.value,
        mb.name,
        mb.paramVarTypes,
        fieldTypes,
        methodReturnTypes,
        stringConstants,
        eventPublishes,
        sqlCalls,
      );
    }

    types.push({
      kind,
      name: nameToken.value,
      qualifiedName,
      span: lineIndex.span(nameToken.start, nameToken.end),
      supers,
      methods,
      isTopLevel,
    });
  };

  // Top-level scan
  let i = 0;
  let modifiers = new Set<string>();
  while (i < tokens.length) {
    const t = tokens[i];
    const v = t.value;

    if (v === "package") {
      let k = i + 1;
      const parts: string[] = [];
      while (k < tokens.length && tokens[k].value !== ";") {
        parts.push(tokens[k].value);
        k++;
      }
      packageName = parts.join("");
      i = k + 1;
      modifiers = new Set();
      continue;
    }

    if (v === "import") {
      let k = i + 1;
      let isStatic = false;
      if (k < tokens.length && tokens[k].value === "static") {
        isStatic = true;
        k++;
      }
      const parts: string[] = [];
      while (k < tokens.length && tokens[k].value !== ";") {
        parts.push(tokens[k].value);
        k++;
      }
      if (!isStatic && parts.length > 0) {
        const full = parts.join("");
        if (full.endsWith(".*")) {
          wildcardImports.push(full.slice(0, -2));
        } else {
          const simple = simpleNameOf(full);
          if (simple) imports[simple] = full;
        }
      }
      i = k + 1;
      modifiers = new Set();
      continue;
    }

    if (v === "@") {
      if (i + 1 < tokens.length && tokens[i + 1].value === "interface") {
        i += 2;
        while (i < tokens.length && tokens[i].value !== "{") i++;
        if (i < tokens.length && tokens[i].value === "{") {
          const c = pairs[i];
          i = c !== -1 ? c + 1 : tokens.length;
        }
        modifiers = new Set();
        continue;
      }
      const res = parseJavaAnnotation(tokens, pairs, i, tokens.length);
      i = res.next;
      continue;
    }

    if (
      v === "public" ||
      v === "protected" ||
      v === "private" ||
      v === "static" ||
      v === "final" ||
      v === "abstract" ||
      v === "strictfp" ||
      v === "sealed"
    ) {
      modifiers.add(v);
      i++;
      continue;
    }

    if (v === "class" || v === "interface" || v === "enum" || v === "record") {
      const nameTok = i + 1 < tokens.length && tokens[i + 1].kind === "ident" ? tokens[i + 1] : undefined;
      if (nameTok) {
        let headerCursor = i + 2;
        if (v === "record" && headerCursor < tokens.length && tokens[headerCursor].value === "<") {
          const after = skipAngle(tokens, headerCursor, tokens.length);
          if (after > headerCursor) headerCursor = after;
        }
        if (v === "record" && headerCursor < tokens.length && tokens[headerCursor].value === "(") {
          const c = pairs[headerCursor];
          if (c !== -1) headerCursor = c + 1;
        }
        let braceIdx = headerCursor;
        while (braceIdx < tokens.length && tokens[braceIdx].value !== "{") {
          if (tokens[braceIdx].value === "(" || tokens[braceIdx].value === "[") {
            const c = pairs[braceIdx];
            if (c !== -1) {
              braceIdx = c + 1;
              continue;
            }
          }
          braceIdx++;
        }
        if (braceIdx < tokens.length && tokens[braceIdx].value === "{") {
          const closeBrace = pairs[braceIdx];
          if (closeBrace !== -1) {
            const kind: TypeDeclKind =
              v === "interface"
                ? "interface"
                : v === "enum"
                  ? "enum"
                  : v === "record"
                    ? "record"
                    : modifiers.has("abstract")
                      ? "abstract_class"
                      : "class";
            const qualifiedName = packageName ? `${packageName}.${nameTok.value}` : nameTok.value;
            const supers = parseJavaSupers(tokens, headerCursor, braceIdx, packageName, imports);
            parseTypeBody(kind, nameTok, qualifiedName, supers, braceIdx, closeBrace, true);
            i = closeBrace + 1;
            modifiers = new Set();
            continue;
          }
        }
      }
    }

    if (v === "{") {
      const c = pairs[i];
      i = c !== -1 ? c + 1 : i + 1;
      modifiers = new Set();
      continue;
    }

    i++;
  }

  return {
    file,
    language: "java",
    packageName,
    imports,
    wildcardImports,
    types,
    eventPublishes,
    sqlCalls,
  };
}

// ============================================================================
// MyBatis 3 (<mapper>) & iBatis 2 (<sqlMap>) Offline XML Parser
// ============================================================================

const MYBATIS_STATEMENT_TAGS = new Set(["select", "insert", "update", "delete"]);
const IBATIS_STATEMENT_TAGS = new Set(["select", "insert", "update", "delete", "statement", "procedure"]);

interface XmlAttr {
  name: string;
  value: string;
  valueStart: number;
  valueEnd: number;
}

function parseXmlAttributes(text: string, start: number, end: number): XmlAttr[] {
  const attrs: XmlAttr[] = [];
  let i = start;
  while (i < end) {
    while (i < end && isWhitespace(text.charCodeAt(i))) i++;
    if (i >= end) break;
    const nameStart = i;
    while (
      i < end &&
      !isWhitespace(text.charCodeAt(i)) &&
      text.charCodeAt(i) !== 61 &&
      text.charCodeAt(i) !== 47 &&
      text.charCodeAt(i) !== 62
    ) {
      i++;
    }
    const name = text.slice(nameStart, i);
    if (!name) {
      i++;
      continue;
    }
    while (i < end && isWhitespace(text.charCodeAt(i))) i++;
    if (i >= end || text.charCodeAt(i) !== 61) continue; // '='
    i++;
    while (i < end && isWhitespace(text.charCodeAt(i))) i++;
    if (i >= end) break;
    const quote = text.charCodeAt(i);
    if (quote !== 34 && quote !== 39) continue;
    const valueStart = i + 1;
    const closeIdx = text.indexOf(String.fromCharCode(quote), valueStart);
    if (closeIdx === -1 || closeIdx > end) break;
    attrs.push({
      name,
      value: text.slice(valueStart, closeIdx),
      valueStart,
      valueEnd: closeIdx,
    });
    i = closeIdx + 1;
  }
  return attrs;
}

function splitXmlQualifiedRef(
  raw: string,
  valueStart: number,
  localNamespace: string,
  lineIndex: LineOffsetIndex,
): { namespace: string; id: string; span: TextSpan } {
  const dot = raw.lastIndexOf(".");
  if (dot !== -1) {
    const ns = raw.slice(0, dot);
    const id = raw.slice(dot + 1);
    const idStart = valueStart + dot + 1;
    return { namespace: ns, id, span: lineIndex.span(idStart, idStart + id.length) };
  }
  return {
    namespace: localNamespace,
    id: raw,
    span: lineIndex.span(valueStart, valueStart + raw.length),
  };
}

export function parseXmlMapperNav(file: string, text: string): FileNavData {
  const empty: FileNavData = {
    file,
    language: "xml",
    packageName: "",
    imports: {},
    wildcardImports: [],
    types: [],
    eventPublishes: [],
    sqlCalls: [],
  };
  if (text.length > MAX_NAV_FILE_BYTES) return empty;
  // Fast pre-check before any scanning: non-mapper XMLs (pom.xml, spring xml, etc.) bail out immediately
  if (!text.includes("<mapper") && !text.includes("<sqlMap")) return empty;

  const len = text.length;
  let i = 0;
  let depth = 0;
  let nodes = 0;
  let rootDialect: "mybatis" | "ibatis" | undefined;
  let namespace = "";
  let namespaceStart = 0;
  let namespaceEnd = 0;

  const statements: XmlMapperStatement[] = [];
  const symbols: XmlMapperSymbol[] = [];
  const refs: XmlMapperRef[] = [];
  let lineIndex: LineOffsetIndex | undefined;
  const getLineIndex = () => (lineIndex ??= new LineOffsetIndex(text));

  while (i < len && nodes < MAX_XML_NODES) {
    const lt = text.indexOf("<", i);
    if (lt === -1) break;
    i = lt;

    // Comment <!-- ... -->
    if (text.startsWith("<!--", i)) {
      const end = text.indexOf("-->", i + 4);
      if (end === -1) break;
      i = end + 3;
      continue;
    }

    // CDATA <![CDATA[ ... ]]>
    if (text.startsWith("<![CDATA[", i)) {
      const end = text.indexOf("]]>", i + 9);
      if (end === -1) break;
      i = end + 3;
      continue;
    }

    // Processing instruction <? ... ?>
    if (text.startsWith("<?", i)) {
      const end = text.indexOf("?>", i + 2);
      if (end === -1) break;
      i = end + 2;
      continue;
    }

    // DOCTYPE / declaration <! ... > (supports internal subset `[ ... ]`)
    if (text.startsWith("<!", i)) {
      let k = i + 2;
      let bracketDepth = 0;
      let quote = 0;
      while (k < len) {
        const c = text.charCodeAt(k);
        if (quote) {
          if (c === quote) quote = 0;
        } else if (c === 34 || c === 39) {
          quote = c;
        } else if (c === 91) {
          bracketDepth++;
        } else if (c === 93 && bracketDepth > 0) {
          bracketDepth--;
        } else if (c === 62 && bracketDepth === 0) {
          k++;
          break;
        }
        k++;
      }
      i = k;
      continue;
    }

    // Closing tag </tag>
    if (i + 1 < len && text.charCodeAt(i + 1) === 47) {
      const gt = text.indexOf(">", i + 2);
      if (gt === -1) break;
      if (depth > 0) depth--;
      i = gt + 1;
      continue;
    }

    // Opening or self-closing tag <tag ... >
    let k = i + 1;
    while (k < len && !isWhitespace(text.charCodeAt(k)) && text.charCodeAt(k) !== 47 && text.charCodeAt(k) !== 62) {
      k++;
    }
    const tagName = text.slice(i + 1, k);
    if (!tagName) {
      i = k + 1;
      continue;
    }

    // Find closing `>` respecting quotes
    let gt = k;
    let quote = 0;
    while (gt < len) {
      const c = text.charCodeAt(gt);
      if (quote) {
        if (c === quote) quote = 0;
      } else if (c === 34 || c === 39) {
        quote = c;
      } else if (c === 62) {
        break;
      }
      gt++;
    }
    if (gt >= len) break;

    const selfClosing = text.charCodeAt(gt - 1) === 47;
    const attrEnd = selfClosing ? gt - 1 : gt;
    nodes++;

    if (depth === 0) {
      if (tagName === "mapper") {
        rootDialect = "mybatis";
      } else if (tagName === "sqlMap") {
        rootDialect = "ibatis";
      } else {
        // Not a MyBatis or iBatis XML file — abort immediately
        return empty;
      }

      const attrs = parseXmlAttributes(text, k, attrEnd);
      const nsAttr = attrs.find((a) => a.name === "namespace");
      if (nsAttr && nsAttr.value.trim()) {
        namespace = nsAttr.value.trim();
        namespaceStart = nsAttr.valueStart;
        namespaceEnd = nsAttr.valueEnd;
      } else if (rootDialect === "mybatis") {
        // MyBatis 3 <mapper> requires a namespace
        return empty;
      }
    } else if (rootDialect) {
      const attrs = parseXmlAttributes(text, k, attrEnd);
      const idx = getLineIndex();

      if (depth === 1) {
        const stmtSet = rootDialect === "mybatis" ? MYBATIS_STATEMENT_TAGS : IBATIS_STATEMENT_TAGS;
        const idAttr = attrs.find((a) => a.name === "id");
        if (idAttr && idAttr.value.trim()) {
          const cleanId = idAttr.value.trim();
          const span = idx.span(idAttr.valueStart, idAttr.valueEnd);
          if (stmtSet.has(tagName)) {
            statements.push({
              id: cleanId,
              tag: tagName as XmlMapperStatement["tag"],
              span,
            });
          } else if (tagName === "sql") {
            symbols.push({ id: cleanId, kind: "fragment", span });
          } else if (tagName === "resultMap") {
            symbols.push({ id: cleanId, kind: "resultMap", span });
          } else if (tagName === "parameterMap" && rootDialect === "ibatis") {
            symbols.push({ id: cleanId, kind: "parameterMap", span });
          }
        }
      }

      // References on any element inside the mapper/sqlMap
      if (tagName === "include") {
        const refid = attrs.find((a) => a.name === "refid");
        if (refid && refid.value && !refid.value.includes("${") && !refid.value.includes("&")) {
          const split = splitXmlQualifiedRef(refid.value.trim(), refid.valueStart, namespace, idx);
          if (split.id) {
            refs.push({ targetNamespace: split.namespace, targetId: split.id, kind: "fragment", span: split.span });
          }
        }
      }

      for (const attr of attrs) {
        if (attr.name === "resultMap" || (attr.name === "extends" && tagName === "resultMap")) {
          if (!attr.value || attr.value.includes("&")) continue;
          let offset = attr.valueStart;
          for (const part of attr.value.split(",")) {
            const trimmed = part.trim();
            if (trimmed && !trimmed.includes("${")) {
              const leading = part.length - part.trimStart().length;
              const split = splitXmlQualifiedRef(trimmed, offset + leading, namespace, idx);
              if (split.id) {
                refs.push({
                  targetNamespace: split.namespace,
                  targetId: split.id,
                  kind: "resultMap",
                  span: split.span,
                });
              }
            }
            offset += part.length + 1;
          }
        } else if (attr.name === "parameterMap" && rootDialect === "ibatis") {
          const trimmed = attr.value.trim();
          if (trimmed && !trimmed.includes("${") && !trimmed.includes("&")) {
            const split = splitXmlQualifiedRef(trimmed, attr.valueStart, namespace, idx);
            if (split.id) {
              refs.push({
                targetNamespace: split.namespace,
                targetId: split.id,
                kind: "parameterMap",
                span: split.span,
              });
            }
          }
        }
      }
    }

    if (!selfClosing) depth++;
    i = gt + 1;
  }

  if (!rootDialect) return empty;
  const idx = getLineIndex();
  const simple = simpleNameOf(namespace);
  const simpleStart = Math.max(namespaceStart, namespaceEnd - simple.length);

  return {
    file,
    language: "xml",
    packageName: "",
    imports: {},
    wildcardImports: [],
    types: [],
    eventPublishes: [],
    sqlCalls: [],
    xmlMapper: {
      dialect: rootDialect,
      namespace,
      namespaceFullSpan: idx.span(namespaceStart, namespaceEnd),
      namespaceSimpleSpan: idx.span(simpleStart, namespaceEnd),
      statements,
      symbols,
      refs,
    },
  };
}

// ============================================================================
// TypeScript / JavaScript Parser (interface / abstract class / class + methods)
// ============================================================================

const TS_NON_METHOD_KEYWORDS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "constructor",
  "function",
  "return",
  "super",
  "new",
]);

function countTopLevelParams(
  tokens: readonly Token[],
  pairs: Int32Array,
  openParen: number,
  closeParen: number,
): number {
  if (closeParen <= openParen + 1) return 0;
  let count = 1;
  let angleDepth = 0;
  let i = openParen + 1;
  while (i < closeParen) {
    const v = tokens[i].value;
    if (v === "(" || v === "[" || v === "{") {
      const c = pairs[i];
      if (c !== -1 && c < closeParen) {
        i = c + 1;
        continue;
      }
    } else if (v === "<") angleDepth++;
    else if (v === ">" && angleDepth > 0) angleDepth--;
    else if (v === "," && angleDepth === 0) {
      // Ignore trailing comma before `)`
      if (i + 1 < closeParen) count++;
    }
    i++;
  }
  return count;
}

export function parseTsNav(file: string, text: string): FileNavData {
  const empty: FileNavData = {
    file,
    language: "typescript",
    packageName: "",
    imports: {},
    wildcardImports: [],
    types: [],
    eventPublishes: [],
    sqlCalls: [],
  };
  if (text.length > MAX_NAV_FILE_BYTES) return empty;

  const tokens = lexCFamily(text, { allowBacktick: true });
  const pairs = buildBracketPairs(tokens);
  const lineIndex = new LineOffsetIndex(text);
  const types: TypeDecl[] = [];

  let i = 0;
  let isAbstract = false;
  while (i < tokens.length) {
    const v = tokens[i].value;
    if (v === "abstract") {
      isAbstract = true;
      i++;
      continue;
    }
    if (v === "interface" || v === "class") {
      const nameTok = i + 1 < tokens.length && tokens[i + 1].kind === "ident" ? tokens[i + 1] : undefined;
      if (nameTok) {
        let braceIdx = i + 2;
        while (braceIdx < tokens.length && tokens[braceIdx].value !== "{" && tokens[braceIdx].value !== ";") {
          braceIdx++;
        }
        if (braceIdx < tokens.length && tokens[braceIdx].value === "{") {
          const closeBrace = pairs[braceIdx];
          if (closeBrace !== -1) {
            const supers = parseJavaSupers(tokens, i + 2, braceIdx, "", {});
            const methods: MethodDecl[] = [];
            const kind: TypeDeclKind =
              v === "interface" ? "interface" : isAbstract ? "abstract_class" : "class";

            let k = braceIdx + 1;
            let memberMods = new Set<string>();
            while (k < closeBrace) {
              const mv = tokens[k].value;
              if (
                mv === "public" ||
                mv === "protected" ||
                mv === "private" ||
                mv === "static" ||
                mv === "readonly" ||
                mv === "abstract" ||
                mv === "async" ||
                mv === "override" ||
                mv === "declare" ||
                mv === "get" ||
                mv === "set"
              ) {
                memberMods.add(mv);
                k++;
                continue;
              }
              if (mv === "@") {
                k++;
                if (k < closeBrace && tokens[k].kind === "ident") k++;
                if (k < closeBrace && tokens[k].value === "(") {
                  const c = pairs[k];
                  if (c !== -1 && c < closeBrace) k = c + 1;
                }
                continue;
              }
              if (mv === "{") {
                const c = pairs[k];
                k = c !== -1 && c < closeBrace ? c + 1 : closeBrace;
                memberMods = new Set();
                continue;
              }
              if (mv === ";") {
                k++;
                memberMods = new Set();
                continue;
              }
              if (tokens[k].kind === "ident" && !TS_NON_METHOD_KEYWORDS.has(mv)) {
                let pIdx = k + 1;
                if (pIdx < closeBrace && tokens[pIdx].value === "?") pIdx++;
                if (pIdx < closeBrace && tokens[pIdx].value === "<") {
                  const after = skipAngle(tokens, pIdx, closeBrace);
                  if (after > pIdx) pIdx = after;
                }
                if (pIdx < closeBrace && tokens[pIdx].value === "(") {
                  const closeParen = pairs[pIdx];
                  if (closeParen !== -1 && closeParen < closeBrace) {
                    const arity = countTopLevelParams(tokens, pairs, pIdx, closeParen);
                    let scan = closeParen + 1;
                    while (scan < closeBrace && tokens[scan].value !== "{" && tokens[scan].value !== ";") {
                      if (tokens[scan].value === "(" || tokens[scan].value === "[") {
                        const c = pairs[scan];
                        if (c !== -1 && c < closeBrace) {
                          scan = c + 1;
                          continue;
                        }
                      }
                      // Handle TS interface methods without trailing semicolons on next line
                      if (
                        kind === "interface" &&
                        scan > closeParen + 1 &&
                        tokens[scan].kind === "ident" &&
                        tokens[scan - 1].value !== ":" &&
                        tokens[scan - 1].value !== "|" &&
                        tokens[scan - 1].value !== "&" &&
                        tokens[scan - 1].value !== "." &&
                        tokens[scan - 1].value !== "<" &&
                        tokens[scan - 1].value !== "," &&
                        lineIndex.position(tokens[scan].start).line > lineIndex.position(tokens[scan - 1].end).line
                      ) {
                        break;
                      }
                      scan++;
                    }
                    methods.push({
                      name: mv,
                      span: lineIndex.span(tokens[k].start, tokens[k].end),
                      arity,
                      isAbstract: kind === "interface" || memberMods.has("abstract"),
                      isStatic: memberMods.has("static"),
                      isPrivate: memberMods.has("private"),
                      isOverride: memberMods.has("override"),
                      paramTypes: [],
                      listenedEvents: [],
                    });
                    if (scan < closeBrace && tokens[scan].value === "{") {
                      const bodyClose = pairs[scan];
                      k = bodyClose !== -1 && bodyClose < closeBrace ? bodyClose + 1 : closeBrace;
                    } else if (scan < closeBrace && tokens[scan].value === ";") {
                      k = scan + 1;
                    } else {
                      k = scan;
                    }
                    memberMods = new Set();
                    continue;
                  }
                }
              }
              k++;
            }

            types.push({
              kind,
              name: nameTok.value,
              qualifiedName: nameTok.value,
              span: lineIndex.span(nameTok.start, nameTok.end),
              supers,
              methods,
              isTopLevel: true,
            });
            i = closeBrace + 1;
            isAbstract = false;
            continue;
          }
        }
      }
    }
    if (v !== "export" && v !== "default" && v !== "declare") {
      isAbstract = false;
    }
    i++;
  }

  return {
    file,
    language: "typescript",
    packageName: "",
    imports: {},
    wildcardImports: [],
    types,
    eventPublishes: [],
    sqlCalls: [],
  };
}

// ============================================================================
// Rust Parser (`trait Foo` <-> `impl Foo for Bar`)
// ============================================================================

function parseRustFnMethods(
  tokens: readonly Token[],
  pairs: Int32Array,
  bodyOpen: number,
  bodyClose: number,
  lineIndex: LineOffsetIndex,
  isTrait: boolean,
): MethodDecl[] {
  const methods: MethodDecl[] = [];
  let i = bodyOpen + 1;
  while (i < bodyClose) {
    const v = tokens[i].value;
    if (v === "{") {
      const c = pairs[i];
      i = c !== -1 && c < bodyClose ? c + 1 : bodyClose;
      continue;
    }
    if (v === "fn" && i + 1 < bodyClose && tokens[i + 1].kind === "ident") {
      const nameTok = tokens[i + 1];
      let pIdx = i + 2;
      if (pIdx < bodyClose && tokens[pIdx].value === "<") {
        const after = skipAngle(tokens, pIdx, bodyClose);
        if (after > pIdx) pIdx = after;
      }
      if (pIdx < bodyClose && tokens[pIdx].value === "(") {
        const closeParen = pairs[pIdx];
        if (closeParen !== -1 && closeParen < bodyClose) {
          const arity = countTopLevelParams(tokens, pairs, pIdx, closeParen);
          let scan = closeParen + 1;
          while (scan < bodyClose && tokens[scan].value !== "{" && tokens[scan].value !== ";") {
            scan++;
          }
          const hasBody = scan < bodyClose && tokens[scan].value === "{";
          methods.push({
            name: nameTok.value,
            span: lineIndex.span(nameTok.start, nameTok.end),
            arity,
            isAbstract: isTrait && !hasBody,
            isStatic: false,
            isPrivate: false,
            isOverride: !isTrait,
            paramTypes: [],
            listenedEvents: [],
          });
          if (hasBody) {
            const c = pairs[scan];
            i = c !== -1 && c < bodyClose ? c + 1 : bodyClose;
          } else {
            i = scan + 1;
          }
          continue;
        }
      }
    }
    i++;
  }
  return methods;
}

export function parseRustNav(file: string, text: string): FileNavData {
  const empty: FileNavData = {
    file,
    language: "rust",
    packageName: "",
    imports: {},
    wildcardImports: [],
    types: [],
    eventPublishes: [],
    sqlCalls: [],
  };
  if (text.length > MAX_NAV_FILE_BYTES) return empty;

  const tokens = lexCFamily(text, { rustLifetimes: true });
  const pairs = buildBracketPairs(tokens);
  const lineIndex = new LineOffsetIndex(text);
  const types: TypeDecl[] = [];

  let i = 0;
  while (i < tokens.length) {
    const v = tokens[i].value;

    // `trait Foo { ... }`
    if (v === "trait" && i + 1 < tokens.length && tokens[i + 1].kind === "ident") {
      const nameTok = tokens[i + 1];
      let braceIdx = i + 2;
      while (braceIdx < tokens.length && tokens[braceIdx].value !== "{" && tokens[braceIdx].value !== ";") {
        braceIdx++;
      }
      if (braceIdx < tokens.length && tokens[braceIdx].value === "{") {
        const closeBrace = pairs[braceIdx];
        if (closeBrace !== -1) {
          const methods = parseRustFnMethods(tokens, pairs, braceIdx, closeBrace, lineIndex, true);
          types.push({
            kind: "trait",
            name: nameTok.value,
            qualifiedName: nameTok.value,
            span: lineIndex.span(nameTok.start, nameTok.end),
            supers: [],
            methods,
            isTopLevel: true,
          });
          i = closeBrace + 1;
          continue;
        }
      }
    }

    // `impl<...> Trait<...> for Target<...> { ... }`
    if (v === "impl") {
      let k = i + 1;
      if (k < tokens.length && tokens[k].value === "<") {
        const after = skipAngle(tokens, k, tokens.length);
        if (after > k) k = after;
      }
      let braceIdx = k;
      let forIdx = -1;
      let angleDepth = 0;
      while (braceIdx < tokens.length && tokens[braceIdx].value !== "{" && tokens[braceIdx].value !== ";") {
        const tv = tokens[braceIdx].value;
        if (tv === "<") angleDepth++;
        else if (tv === ">" && angleDepth > 0) angleDepth--;
        else if (tv === "for" && angleDepth === 0 && forIdx === -1) forIdx = braceIdx;
        else if (tv === "where" && angleDepth === 0) break;
        braceIdx++;
      }
      while (braceIdx < tokens.length && tokens[braceIdx].value !== "{" && tokens[braceIdx].value !== ";") {
        braceIdx++;
      }
      if (forIdx !== -1 && braceIdx < tokens.length && tokens[braceIdx].value === "{") {
        const closeBrace = pairs[braceIdx];
        if (closeBrace !== -1) {
          // Extract trait name (last ident before `<` or `for`)
          let traitTok: Token | undefined;
          let tScan = k;
          while (tScan < forIdx) {
            if (tokens[tScan].value === "<") {
              const after = skipAngle(tokens, tScan, forIdx);
              if (after > tScan) {
                tScan = after;
                continue;
              }
            }
            if (tokens[tScan].kind === "ident") traitTok = tokens[tScan];
            tScan++;
          }
          // Extract target type name (first ident path after `for`)
          let targetTok: Token | undefined;
          let targetScan = forIdx + 1;
          while (targetScan < braceIdx && tokens[targetScan].value !== "where") {
            if (tokens[targetScan].value === "<") {
              const after = skipAngle(tokens, targetScan, braceIdx);
              if (after > targetScan) {
                targetScan = after;
                continue;
              }
            }
            if (tokens[targetScan].kind === "ident") {
              targetTok = tokens[targetScan];
              if (targetScan + 1 >= braceIdx || tokens[targetScan + 1].value !== "::") break;
            }
            targetScan++;
          }
          if (traitTok && targetTok) {
            const methods = parseRustFnMethods(tokens, pairs, braceIdx, closeBrace, lineIndex, false);
            types.push({
              kind: "impl",
              name: `${targetTok.value} (${traitTok.value})`,
              qualifiedName: `impl::${traitTok.value}::for::${targetTok.value}`,
              implTarget: targetTok.value,
              span: lineIndex.span(targetTok.start, targetTok.end),
              supers: [
                {
                  rawName: traitTok.value,
                  qualifiedName: traitTok.value,
                  simpleName: traitTok.value,
                  relation: "implements",
                  typeArgs: [],
                },
              ],
              methods,
              isTopLevel: true,
            });
          }
          i = closeBrace + 1;
          continue;
        }
      }
    }

    if (v === "{") {
      const c = pairs[i];
      i = c !== -1 ? c + 1 : i + 1;
      continue;
    }

    i++;
  }

  return {
    file,
    language: "rust",
    packageName: "",
    imports: {},
    wildcardImports: [],
    types,
    eventPublishes: [],
    sqlCalls: [],
  };
}

// ============================================================================
// Kotlin Parser (interface / class + methods + Spring Events)
// ============================================================================

export function parseKotlinNav(file: string, text: string): FileNavData {
  const empty: FileNavData = {
    file,
    language: "kotlin",
    packageName: "",
    imports: {},
    wildcardImports: [],
    types: [],
    eventPublishes: [],
    sqlCalls: [],
  };
  if (text.length > MAX_NAV_FILE_BYTES) return empty;

  const tokens = lexCFamily(text, { allowTripleQuote: true });
  const pairs = buildBracketPairs(tokens);
  const lineIndex = new LineOffsetIndex(text);

  let packageName = "";
  const imports: Record<string, string> = {};
  const wildcardImports: string[] = [];
  const types: TypeDecl[] = [];
  const eventPublishes: EventPublishCall[] = [];

  let i = 0;
  let modifiers = new Set<string>();
  while (i < tokens.length) {
    const v = tokens[i].value;
    if (v === "package") {
      const line = lineIndex.position(tokens[i].start).line;
      let k = i + 1;
      const parts: string[] = [];
      while (k < tokens.length && tokens[k].value !== ";" && lineIndex.position(tokens[k].start).line === line) {
        parts.push(tokens[k].value);
        k++;
      }
      packageName = parts.join("");
      i = k;
      modifiers = new Set();
      continue;
    }
    if (v === "import") {
      const line = lineIndex.position(tokens[i].start).line;
      let k = i + 1;
      const parts: string[] = [];
      while (k < tokens.length && tokens[k].value !== ";" && lineIndex.position(tokens[k].start).line === line) {
        if (tokens[k].value === "as") break;
        parts.push(tokens[k].value);
        k++;
      }
      const full = parts.join("");
      if (full.endsWith(".*")) wildcardImports.push(full.slice(0, -2));
      else if (full) imports[simpleNameOf(full)] = full;
      while (k < tokens.length && lineIndex.position(tokens[k].start).line === line) k++;
      i = k;
      modifiers = new Set();
      continue;
    }
    if (v === "abstract" || v === "open" || v === "sealed" || v === "data" || v === "enum") {
      modifiers.add(v);
      i++;
      continue;
    }
    if (v === "interface" || v === "class") {
      const nameTok = i + 1 < tokens.length && tokens[i + 1].kind === "ident" ? tokens[i + 1] : undefined;
      if (nameTok) {
        let k = i + 2;
        if (k < tokens.length && tokens[k].value === "<") {
          const after = skipAngle(tokens, k, tokens.length);
          if (after > k) k = after;
        }
        // Skip primary constructor `(...)`
        if (k < tokens.length && tokens[k].value === "(") {
          const c = pairs[k];
          if (c !== -1) k = c + 1;
        }
        const supers: SuperTypeRef[] = [];
        let braceIdx = k;
        while (braceIdx < tokens.length && tokens[braceIdx].value !== "{" && tokens[braceIdx].value !== "class" && tokens[braceIdx].value !== "interface") {
          if (tokens[braceIdx].value === "(") {
            const c = pairs[braceIdx];
            if (c !== -1) {
              braceIdx = c + 1;
              continue;
            }
          }
          braceIdx++;
        }
        // Parse `: Super1(), Super2`
        if (k < braceIdx && tokens[k].value === ":") {
          let s = k + 1;
          while (s < braceIdx) {
            if (tokens[s].kind === "ident") {
              const parsed = parseJavaDottedType(tokens, s, braceIdx, packageName, imports);
              if (parsed) {
                let next = parsed.next;
                const hasCtor = next < braceIdx && tokens[next].value === "(";
                if (hasCtor) {
                  const c = pairs[next];
                  if (c !== -1 && c < braceIdx) next = c + 1;
                }
                supers.push({
                  ...parsed.ref,
                  relation: hasCtor ? "extends" : "implements",
                  typeArgs: parsed.typeArgs,
                });
                s = next;
                continue;
              }
            }
            s++;
          }
        }
        const methods: MethodDecl[] = [];
        const kind: TypeDeclKind =
          v === "interface"
            ? "interface"
            : modifiers.has("abstract")
              ? "abstract_class"
              : modifiers.has("enum")
                ? "enum"
                : "class";
        const qualifiedName = packageName ? `${packageName}.${nameTok.value}` : nameTok.value;

        if (braceIdx < tokens.length && tokens[braceIdx].value === "{") {
          const closeBrace = pairs[braceIdx];
          if (closeBrace !== -1) {
            let m = braceIdx + 1;
            let anns: ParsedAnnotation[] = [];
            let mMods = new Set<string>();
            while (m < closeBrace) {
              const mv = tokens[m].value;
              if (mv === "@") {
                const res = parseJavaAnnotation(tokens, pairs, m, closeBrace);
                anns.push(res.ann);
                m = res.next;
                continue;
              }
              if (mv === "override" || mv === "abstract" || mv === "private" || mv === "open" || mv === "suspend") {
                mMods.add(mv);
                m++;
                continue;
              }
              if (mv === "fun" && m + 1 < closeBrace && tokens[m + 1].kind === "ident") {
                const fnTok = tokens[m + 1];
                let pIdx = m + 2;
                if (pIdx < closeBrace && tokens[pIdx].value === "<") {
                  const after = skipAngle(tokens, pIdx, closeBrace);
                  if (after > pIdx) pIdx = after;
                }
                if (pIdx < closeBrace && tokens[pIdx].value === "(") {
                  const closeParen = pairs[pIdx];
                  if (closeParen !== -1 && closeParen < closeBrace) {
                    // Kotlin params: `name: Type`
                    const paramTypes: TypeRef[] = [];
                    const paramMap = new Map<string, TypeRef>();
                    let p = pIdx + 1;
                    while (p < closeParen) {
                      if (tokens[p].kind === "ident" && p + 2 < closeParen && tokens[p + 1].value === ":") {
                        const pName = tokens[p].value;
                        const pt = parseJavaDottedType(tokens, p + 2, closeParen, packageName, imports);
                        if (pt) {
                          paramTypes.push(pt.ref);
                          paramMap.set(pName, pt.ref);
                          p = pt.next;
                          continue;
                        }
                      }
                      p++;
                    }
                    const listenedEvents: TypeRef[] = [];
                    let hasListener = false;
                    for (const ann of anns) {
                      if (JAVA_EVENT_LISTENER_ANNOTATIONS.has(ann.simpleName)) {
                        hasListener = true;
                        for (const cls of ann.classArgs) listenedEvents.push(makeTypeRef(cls, packageName, imports));
                      }
                    }
                    if (hasListener && listenedEvents.length === 0) {
                      for (const pt of paramTypes) {
                        if (!JAVA_PRIMITIVES_AND_IGNORED_TYPES.has(pt.simpleName)) listenedEvents.push(pt);
                      }
                    }

                    let bodyStart = closeParen + 1;
                    while (
                      bodyStart < closeBrace &&
                      tokens[bodyStart].value !== "{" &&
                      tokens[bodyStart].value !== "fun" &&
                      tokens[bodyStart].value !== "@"
                    ) {
                      bodyStart++;
                    }
                    const hasBody = bodyStart < closeBrace && tokens[bodyStart].value === "{";
                    methods.push({
                      name: fnTok.value,
                      span: lineIndex.span(fnTok.start, fnTok.end),
                      arity: paramTypes.length,
                      isAbstract: mMods.has("abstract") || (kind === "interface" && !hasBody),
                      isStatic: false,
                      isPrivate: mMods.has("private"),
                      isOverride: mMods.has("override"),
                      paramTypes,
                      listenedEvents,
                    });
                    if (hasBody) {
                      const bodyClose = pairs[bodyStart];
                      if (bodyClose !== -1 && bodyClose < closeBrace) {
                        scanJavaMethodBody(
                          tokens,
                          pairs,
                          bodyStart,
                          bodyClose,
                          lineIndex,
                          packageName,
                          imports,
                          nameTok.value,
                          fnTok.value,
                          paramMap,
                          new Map(),
                          new Map(),
                          new Map(),
                          eventPublishes,
                          [],
                        );
                        m = bodyClose + 1;
                      } else {
                        m = closeBrace;
                      }
                    } else {
                      m = bodyStart;
                    }
                    anns = [];
                    mMods = new Set();
                    continue;
                  }
                }
              }
              if (mv === "{") {
                const c = pairs[m];
                m = c !== -1 && c < closeBrace ? c + 1 : closeBrace;
                anns = [];
                mMods = new Set();
                continue;
              }
              m++;
            }
            i = closeBrace + 1;
          } else {
            i = braceIdx + 1;
          }
        } else {
          i = braceIdx;
        }
        types.push({
          kind,
          name: nameTok.value,
          qualifiedName,
          span: lineIndex.span(nameTok.start, nameTok.end),
          supers,
          methods,
          isTopLevel: true,
        });
        modifiers = new Set();
        continue;
      }
    }
    i++;
  }

  return {
    file,
    language: "kotlin",
    packageName,
    imports,
    wildcardImports,
    types,
    eventPublishes,
    sqlCalls: [],
  };
}

// ============================================================================
// Unified File Dispatcher
// ============================================================================

export function detectNavLanguage(filePath: string): NavLanguage {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".java") return "java";
  if (ext === ".xml") return "xml";
  if (ext === ".kt" || ext === ".kts") return "kotlin";
  if (ext === ".ts" || ext === ".tsx" || ext === ".mts" || ext === ".cts") return "typescript";
  if (ext === ".rs") return "rust";
  return "other";
}

export function parseNavFile(file: string, text: string): FileNavData {
  const language = detectNavLanguage(file);
  switch (language) {
    case "java":
      return parseJavaNav(file, text);
    case "xml":
      return parseXmlMapperNav(file, text);
    case "typescript":
      return parseTsNav(file, text);
    case "rust":
      return parseRustNav(file, text);
    case "kotlin":
      return parseKotlinNav(file, text);
    default:
      return {
        file,
        language: "other",
        packageName: "",
        imports: {},
        wildcardImports: [],
        types: [],
        eventPublishes: [],
        sqlCalls: [],
      };
  }
}
