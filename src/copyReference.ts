import path from "node:path";

/**
 * Copy Reference builds an IntelliJ-style qualified reference from the symbol
 * under the caret, for example:
 *
 *   com.zhongan.castle.zeus.ops.api.controller.ZenithRuleController#bindChatId
 *
 * The module is intentionally free of `vscode` imports so the reference rules
 * can be unit-tested with plain node:test, while the command adapter in
 * `copyReferenceCommand.ts` maps VS Code types into these plain structures.
 */

/**
 * Numeric values are identical to `vscode.SymbolKind`.
 *
 * NOTE: VS Code's enum is 0-based (unlike LSP's 1-based SymbolKind). Keep this
 * in sync; `test/host.cjs` compares every entry against the real VS Code enum.
 */
export const RefSymbolKind = {
  File: 0,
  Module: 1,
  Namespace: 2,
  Package: 3,
  Class: 4,
  Method: 5,
  Property: 6,
  Field: 7,
  Constructor: 8,
  Enum: 9,
  Interface: 10,
  Function: 11,
  Variable: 12,
  Constant: 13,
  String: 14,
  Number: 15,
  Boolean: 16,
  Array: 17,
  Object: 18,
  Key: 19,
  Null: 20,
  EnumMember: 21,
  Struct: 22,
  Event: 23,
  Operator: 24,
  TypeParameter: 25,
} as const;

export interface RefPosition {
  line: number;
  character: number;
}

export interface RefRange {
  start: RefPosition;
  end: RefPosition;
}

/** Minimal structural copy of `vscode.DocumentSymbol`. */
export interface RefSymbol {
  name: string;
  detail?: string;
  kind?: number;
  range: RefRange;
  selectionRange: RefRange;
  children?: RefSymbol[];
  /** Present on flat `SymbolInformation` results; used to rebuild containers. */
  containerName?: string;
}

/** Everything needed to turn a symbol chain into a language-specific reference. */
export interface ReferenceContext {
  languageId: string;
  filePath: string;
  documentText: string;
  workspaceRoot?: string;
  /** Go module path plus the relative package directory, e.g. github.com/acme/repo/pkg. */
  goModule?: string;
  /** Directory that owns the nearest Cargo.toml. */
  cargoDir?: string;
  /** Package name declared in Cargo.toml. */
  cargoPackage?: string;
  /** Dotted Python module path resolved from `__init__.py` packages. */
  pythonModule?: string;
}

type ReferenceLanguage =
  | "java"
  | "kotlin"
  | "scala"
  | "python"
  | "go"
  | "rust"
  | "csharp"
  | "cpp"
  | "php"
  | "ruby"
  | "default";

const MEMBER_KINDS = new Set<number>([
  RefSymbolKind.Method,
  RefSymbolKind.Property,
  RefSymbolKind.Field,
  RefSymbolKind.Constructor,
  RefSymbolKind.Function,
  RefSymbolKind.Variable,
  RefSymbolKind.Constant,
  RefSymbolKind.EnumMember,
  RefSymbolKind.Event,
  RefSymbolKind.Operator,
]);

const METHOD_LIKE_KINDS = new Set<number>([
  RefSymbolKind.Method,
  RefSymbolKind.Function,
  RefSymbolKind.Constructor,
]);

/** Symbols that describe the file/package container rather than a declaration. */
const CONTAINER_KINDS = new Set<number>([
  RefSymbolKind.File,
  RefSymbolKind.Package,
]);

function comparePositions(a: RefPosition, b: RefPosition): number {
  return a.line === b.line ? a.character - b.character : a.line - b.line;
}

function rangeContains(range: RefRange, position: RefPosition): boolean {
  return (
    comparePositions(range.start, position) <= 0 &&
    comparePositions(position, range.end) <= 0
  );
}

function rangeScore(range: RefRange): number {
  return (
    (range.end.line - range.start.line) * 1_000_000 +
    (range.end.character - range.start.character)
  );
}

/**
 * Resolve the outer-to-inner chain of symbols containing `position`.
 *
 * A hit on `selectionRange` wins over a hit on the full `range` because the
 * selection range points at the declaration name, while the full range also
 * covers the whole body (which is what we want when the caret sits inside a
 * method body).
 */
export function resolveSymbolChain(
  symbols: RefSymbol[],
  position: RefPosition,
): RefSymbol[] {
  const chain: RefSymbol[] = [];
  let candidates = symbols;
  while (candidates.length) {
    let best: RefSymbol | undefined;
    let bestScore = Number.MAX_SAFE_INTEGER;
    for (const symbol of candidates) {
      const inSelection = rangeContains(symbol.selectionRange, position);
      const inRange = rangeContains(symbol.range, position);
      if (!inSelection && !inRange) continue;
      const score =
        (inSelection ? 0 : 1_000_000_000) + rangeScore(symbol.range);
      if (score < bestScore) {
        best = symbol;
        bestScore = score;
      }
    }
    if (!best) break;
    chain.push(best);
    candidates = best.children || [];
  }
  return chain;
}

/**
 * Remove display-only decorations that language servers sometimes include in
 * symbol names: generic arguments, parameter lists, accessor prefixes, and
 * rust-analyzer's `impl ... for ...` block headers.
 */
export function cleanSymbolName(raw: string): string {
  let name = raw.trim();
  if (
    name.length > 1 &&
    ((name.startsWith("`") && name.endsWith("`")) ||
      (name.startsWith("'") && name.endsWith("'")) ||
      (name.startsWith('"') && name.endsWith('"')))
  ) {
    name = name.slice(1, -1);
  }
  // `impl Trait for Type` is an impl block, not a type of its own.
  name = name.replace(/^impl(?:<[^>]*>)?\s+(?:[\w:]+\s+for\s+)?/, "");
  // TypeScript / JavaScript accessor symbols are reported as `get foo`.
  name = name.replace(/^(?:get|set)\s+/, "");
  name = name.replace(/<.*>$/, "").replace(/\(.*\)$/, "");
  return name.trim();
}

function isMemberSymbol(symbol: RefSymbol): boolean {
  return !!symbol.kind && MEMBER_KINDS.has(symbol.kind);
}

/** Local variables live inside a method, so IDEA joins them with a dot. */
function isLocalVariable(symbol: RefSymbol, parent?: RefSymbol): boolean {
  return (
    !!parent &&
    !!parent.kind &&
    METHOD_LIKE_KINDS.has(parent.kind) &&
    !!symbol.kind &&
    (symbol.kind === RefSymbolKind.Variable ||
      symbol.kind === RefSymbolKind.Constant)
  );
}

export function parsePackageDeclaration(text: string): string | undefined {
  return /(?:^|\n)\s*package\s+(?!object\b)([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*;?/.exec(
    text,
  )?.[1];
}

/**
 * Derive a Java/Kotlin package from a Maven or Gradle source directory when
 * the document has no `package` statement yet (for example while typing).
 */
export function packageFromSourcePath(filePath: string): string | undefined {
  const normalized = filePath.replaceAll("\\", "/");
  const match =
    /\/src\/(?:main|test|it)\/(?:java|kotlin|groovy|scala)\/(.+)$/i.exec(
      normalized,
    ) || /\/src\/(?:java|kotlin|groovy|scala)\/(.+)$/i.exec(normalized);
  if (!match) return undefined;
  const parts = match[1].split("/").filter(Boolean);
  parts.pop();
  return parts.length ? parts.join(".") : undefined;
}

export function parseCSharpNamespace(text: string): string | undefined {
  return /(?:^|\n)\s*namespace\s+([A-Za-z_][\w.]*)\s*[;{]/.exec(text)?.[1];
}

export function parsePhpNamespace(text: string): string | undefined {
  return /(?:^|\n)\s*namespace\s+([A-Za-z_\\][\w\\]*)\s*[;{]/.exec(text)?.[1];
}

function normalizeLanguage(languageId: string): ReferenceLanguage {
  switch (languageId.toLowerCase()) {
    case "java":
    case "groovy":
      return "java";
    case "kotlin":
    case "kotlinscript":
      return "kotlin";
    case "scala":
      return "scala";
    case "python":
      return "python";
    case "go":
      return "go";
    case "rust":
      return "rust";
    case "csharp":
    case "c#":
      return "csharp";
    case "c":
    case "cpp":
      return "cpp";
    case "php":
      return "php";
    case "ruby":
      return "ruby";
    default:
      return "default";
  }
}

function javaLikeReference(
  symbols: RefSymbol[],
  context: ReferenceContext,
): string {
  const pkg =
    parsePackageDeclaration(context.documentText) ||
    packageFromSourcePath(context.filePath) ||
    "";
  let reference = pkg;
  for (let i = 0; i < symbols.length; i++) {
    const symbol = symbols[i];
    const name = cleanSymbolName(symbol.name);
    const parent = symbols[i - 1];
    let separator = "";
    if (reference) {
      separator = isLocalVariable(symbol, parent)
        ? "."
        : isMemberSymbol(symbol) && i > 0
          ? "#"
          : ".";
    }
    reference += separator + name;
  }
  return reference;
}

function pythonModuleFromPath(context: ReferenceContext): string | undefined {
  const base = path
    .basename(context.filePath)
    .replace(/\.(?:pyi?|pyw)$/i, "");
  const parts: string[] = [];
  if (context.workspaceRoot) {
    const relative = path.relative(
      context.workspaceRoot,
      path.dirname(context.filePath),
    );
    if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) {
      parts.push(...relative.split(path.sep).filter(Boolean));
      while (
        parts.length &&
        ["src", "lib", "app", "python", "source", "sources"].includes(
          parts[0],
        )
      ) {
        parts.shift();
      }
    }
  }
  if (base && base !== "__init__") parts.push(base);
  return parts.join(".") || undefined;
}

function pythonReference(
  symbols: RefSymbol[],
  context: ReferenceContext,
): string {
  let reference = context.pythonModule || pythonModuleFromPath(context) || "";
  for (const symbol of symbols) {
    const name = cleanSymbolName(symbol.name);
    reference += (reference ? "." : "") + name;
  }
  return reference;
}

function goPackageFromPath(context: ReferenceContext): string | undefined {
  if (!context.workspaceRoot) return undefined;
  const relative = path.relative(
    context.workspaceRoot,
    path.dirname(context.filePath),
  );
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    return undefined;
  }
  return relative.split(path.sep).filter(Boolean).join("/") || undefined;
}

const GO_RECEIVER_FUNC_RE = /^func\s*\(\s*\w+\s+(\*?)([\w$]+(?:\[[^\]]*\])?)\s*\)/;
const GO_RECEIVER_CALL_RE = /^\(\s*(\*?)([\w$]+(?:\[[^\]]*\])?)\s*\)\s*\.\s*\w+/;

function goReceiverType(
  detail: string | undefined,
): { name: string; pointer: boolean } | undefined {
  const input = detail || "";
  const match = GO_RECEIVER_FUNC_RE.exec(input) || GO_RECEIVER_CALL_RE.exec(input);
  if (!match) return undefined;
  return { name: match[2], pointer: match[1] === "*" };
}

function normalizeGoTypeName(value: string): string {
  return value
    .replace(/\[.*\]$/, "")
    .replace(/^\(\*|\)$/g, "")
    .replace(/^\*+/, "");
}

function goReference(
  symbols: RefSymbol[],
  context: ReferenceContext,
): string {
  // Go servers may expose the package clause as a Module/Package symbol; the
  // import path already carries the package name.
  const decls = symbols.filter(
    (symbol) => symbol.kind !== RefSymbolKind.Module,
  );
  const names = decls.map((symbol) => cleanSymbolName(symbol.name));
  // GoLand renders pointer receivers as `pkg.(*Type).Method`; gopls exposes
  // the receiver signature in the method symbol's detail text.
  const method = decls[decls.length - 1];
  const receiver = goReceiverType(method?.detail);
  if (receiver && decls.length >= 2) {
    const parent = cleanSymbolName(decls[decls.length - 2].name);
    if (normalizeGoTypeName(receiver.name) === normalizeGoTypeName(parent)) {
      names[decls.length - 2] = receiver.pointer
        ? `(*${receiver.name})`
        : receiver.name;
    }
  } else if (receiver && decls.length === 1) {
    // Some Go servers report methods as flat top-level symbols.
    names.unshift(receiver.pointer ? `(*${receiver.name})` : receiver.name);
  }
  let reference = context.goModule || goPackageFromPath(context) || "";
  for (const name of names) {
    reference += (reference ? "." : "") + name;
  }
  return reference;
}

function rustModuleParts(context: ReferenceContext): string[] {
  let relative: string | undefined;
  if (context.cargoDir) {
    const fromCargo = path.relative(context.cargoDir, context.filePath);
    if (fromCargo && !fromCargo.startsWith("..")) relative = fromCargo;
  }
  if (!relative && context.workspaceRoot) {
    const fromRoot = path.relative(context.workspaceRoot, context.filePath);
    if (fromRoot && !fromRoot.startsWith("..")) relative = fromRoot;
  }
  if (!relative) return [];
  const parts = relative.split(/[\\/]/).filter(Boolean);
  if (parts[0] === "src") {
    parts.shift();
    const next = parts[0] as string | undefined;
    // `src/bin/<name>.rs` and `src/bin/<name>/main.rs` are binary crate roots,
    // not `crate::bin::<name>` modules. Modules beside main.rs stay modules.
    if (next === "bin" && parts.length >= 2) {
      const binaryName = parts[1].replace(/\.rs$/i, "");
      parts.splice(0, 2);
      const binFile = parts.pop();
      if (
        binFile === "main.rs" ||
        binFile === "mod.rs" ||
        binFile === `${binaryName}.rs`
      ) {
        return parts;
      }
      if (binFile) parts.push(binFile.replace(/\.rs$/i, ""));
      return parts;
    }
  }
  const fileName = parts.pop();
  if (fileName && !/^(?:mod|lib|main)\.rs$/i.test(fileName)) {
    parts.push(fileName.replace(/\.rs$/i, ""));
  }
  return parts;
}

function isRustCrateSource(context: ReferenceContext): boolean {
  const base = context.cargoDir || context.workspaceRoot;
  if (base) {
    const relative = path.relative(base, context.filePath);
    return relative.split(/[\\/]/)[0] === "src";
  }
  return /(^|\/)src\//.test(context.filePath.replaceAll("\\", "/"));
}

function rustReference(
  symbols: RefSymbol[],
  context: ReferenceContext,
): string {
  const crate = isRustCrateSource(context)
    ? "crate"
    : context.cargoPackage?.replace(/-/g, "_") || "crate";
  let reference = crate;
  for (const part of rustModuleParts(context)) {
    reference += `::${part}`;
  }
  for (const symbol of symbols) {
    reference += `::${cleanSymbolName(symbol.name)}`;
  }
  return reference;
}

function csharpReference(
  symbols: RefSymbol[],
  context: ReferenceContext,
): string {
  // If the language server already exposes namespaces as symbols, they carry
  // the full namespace path; do not prepend the parsed declaration as well.
  const hasNamespaceSymbol = symbols.some(
    (symbol) => symbol.kind === RefSymbolKind.Namespace,
  );
  let reference = hasNamespaceSymbol
    ? ""
    : parseCSharpNamespace(context.documentText) || "";
  for (const symbol of symbols) {
    reference += (reference ? "." : "") + cleanSymbolName(symbol.name);
  }
  return reference;
}

function cppReference(symbols: RefSymbol[]): string {
  return symbols.map((symbol) => cleanSymbolName(symbol.name)).join("::");
}

function phpReference(
  symbols: RefSymbol[],
  context: ReferenceContext,
): string {
  // Namespace symbols already contain the fully qualified path.
  const hasNamespaceSymbol = symbols.some(
    (symbol) => symbol.kind === RefSymbolKind.Namespace,
  );
  let reference = hasNamespaceSymbol
    ? ""
    : parsePhpNamespace(context.documentText) || "";
  for (let i = 0; i < symbols.length; i++) {
    const symbol = symbols[i];
    const name = cleanSymbolName(symbol.name);
    const separator = !reference
      ? ""
      : isMemberSymbol(symbol) && i > 0
        ? "::"
        : "\\";
    reference += separator + name;
  }
  return reference;
}

function rubyReference(symbols: RefSymbol[]): string {
  let reference = "";
  for (let i = 0; i < symbols.length; i++) {
    const symbol = symbols[i];
    const name = cleanSymbolName(symbol.name);
    const separator = !reference
      ? ""
      : isMemberSymbol(symbol) && i > 0
        ? "#"
        : "::";
    reference += separator + name;
  }
  return reference;
}

function fileReferencePath(context: ReferenceContext): string {
  if (context.workspaceRoot) {
    const relative = path.relative(context.workspaceRoot, context.filePath);
    if (
      relative &&
      !relative.startsWith("..") &&
      !path.isAbsolute(relative)
    ) {
      return relative.replaceAll("\\", "/");
    }
  }
  return path.basename(context.filePath);
}

function defaultReference(
  symbols: RefSymbol[],
  context: ReferenceContext,
): string {
  const names = symbols.map((symbol) => cleanSymbolName(symbol.name)).join(".");
  const file = fileReferencePath(context);
  if (!names) return file;
  return `${file ? file + "#" : "#"}${names}`;
}

/** Language roots that are already prepended by the reference formatter. */
function containerRoots(context: ReferenceContext): string[] {
  const language = normalizeLanguage(context.languageId);
  const roots: string[] = [];
  if (language === "java" || language === "kotlin" || language === "scala") {
    const pkg =
      parsePackageDeclaration(context.documentText) ||
      packageFromSourcePath(context.filePath);
    if (pkg) roots.push(pkg);
  } else if (language === "python") {
    const module = context.pythonModule || pythonModuleFromPath(context);
    if (module) roots.push(module);
  } else if (language === "csharp") {
    const namespace = parseCSharpNamespace(context.documentText);
    if (namespace) roots.push(namespace);
  } else if (language === "php") {
    const namespace = parsePhpNamespace(context.documentText);
    if (namespace) roots.push(namespace);
  } else if (language === "go" && context.goModule) {
    roots.push(context.goModule);
    const pkg = context.goModule.split("/").pop();
    if (pkg) roots.push(pkg);
  } else if (language === "rust") {
    roots.push("crate");
    const modulePath = rustModuleParts(context).join("::");
    if (modulePath) roots.push(modulePath);
    if (context.cargoPackage) {
      roots.push(context.cargoPackage.replace(/-/g, "_"));
    }
  }
  return roots;
}

function stripContainerRoot(
  container: string,
  context: ReferenceContext,
): string {
  let cleaned = container.trim();
  for (const root of containerRoots(context)) {
    if (!root) continue;
    if (cleaned === root) return "";
    for (const separator of [".", "::", "\\", "/"]) {
      const prefix = root + separator;
      if (cleaned.startsWith(prefix)) {
        cleaned = cleaned.slice(prefix.length);
        break;
      }
    }
  }
  return cleaned;
}

/**
 * Flat providers (`SymbolInformation[]`) do not expose a children tree. Use
 * `containerName` to rebuild the outer type chain, dropping the language root
 * that the formatter will prepend anyway (for example a Java package).
 */
function expandFlatSymbol(
  chain: RefSymbol[],
  context: ReferenceContext,
): RefSymbol[] {
  if (chain.length !== 1) return chain;
  const symbol = chain[0];
  if (!symbol.containerName?.trim()) return chain;
  const cleaned = stripContainerRoot(symbol.containerName, context);
  const names = cleaned
    .split(/[.\\/:]+/)
    .map((name) => name.trim())
    .filter(Boolean);
  if (!names.length) return chain;
  return [
    ...names.map((name) => makeTextSymbol(name, RefSymbolKind.Class)),
    symbol,
  ];
}

/** Build the IDEA-style qualified reference for an outer-to-inner symbol chain. */
export function buildSymbolReference(
  chain: RefSymbol[],
  context: ReferenceContext,
): string | undefined {
  // Package/module/file symbols are containers; language-specific roots are
  // derived from the file path or manifest instead of symbol names.
  const symbols = expandFlatSymbol(chain, context).filter(
    (symbol) =>
      !!cleanSymbolName(symbol.name) &&
      (!symbol.kind || !CONTAINER_KINDS.has(symbol.kind)),
  );
  if (!symbols.length) return undefined;

  switch (normalizeLanguage(context.languageId)) {
    case "java":
    case "kotlin":
    case "scala":
      return javaLikeReference(symbols, context) || undefined;
    case "python":
      return pythonReference(symbols, context) || undefined;
    case "go":
      return goReference(symbols, context) || undefined;
    case "rust":
      return rustReference(symbols, context) || undefined;
    case "csharp":
      return csharpReference(symbols, context) || undefined;
    case "cpp":
      return cppReference(symbols) || undefined;
    case "php":
      return phpReference(symbols, context) || undefined;
    case "ruby":
      return rubyReference(symbols) || undefined;
    default:
      return defaultReference(symbols, context) || undefined;
  }
}

/** Reference for the file itself, used when no symbol can be resolved. */
export function buildFileReference(context: ReferenceContext): string {
  const base = path.basename(context.filePath);
  switch (normalizeLanguage(context.languageId)) {
    case "java":
    case "kotlin":
    case "scala": {
      const pkg =
        parsePackageDeclaration(context.documentText) ||
        packageFromSourcePath(context.filePath) ||
        "";
      const type = base.replace(/\.(?:java|kt|kts|scala|groovy)$/i, "");
      return pkg ? `${pkg}.${type}` : type;
    }
    case "python":
      return (
        context.pythonModule ||
        pythonModuleFromPath(context) ||
        base.replace(/\.(?:pyi?|pyw)$/i, "")
      );
    case "go":
      return context.goModule || goPackageFromPath(context) || base;
    case "rust": {
      const crate = isRustCrateSource(context)
        ? "crate"
        : context.cargoPackage?.replace(/-/g, "_") || "crate";
      return [crate, ...rustModuleParts(context)].join("::");
    }
    case "csharp": {
      const namespace = parseCSharpNamespace(context.documentText) || "";
      const type = base.replace(/\.cs$/i, "");
      return namespace ? `${namespace}.${type}` : type;
    }
    case "php": {
      const namespace = parsePhpNamespace(context.documentText) || "";
      const type = base.replace(/\.php$/i, "");
      return namespace ? `${namespace}\\${type}` : type;
    }
    default:
      return fileReferencePath(context);
  }
}

function blankSlicePreservingNewlines(text: string, from: number, to: number): string {
  let out = "";
  let runStart = from;
  for (let i = from; i < to; i++) {
    const code = text.charCodeAt(i);
    if (code === 10 || code === 13) {
      if (i > runStart) out += " ".repeat(i - runStart);
      out += text[i];
      runStart = i + 1;
    }
  }
  if (to > runStart) out += " ".repeat(to - runStart);
  return out;
}

/**
 * Replace comments and string/char literals with spaces while preserving the
 * document length and offsets. The brace scanner then cannot be confused by
 * braces inside literals.
 */
export function maskCodeLiterals(text: string): string {
  const chunks: string[] = [];
  const length = text.length;
  let segStart = 0;
  let i = 0;
  while (i < length) {
    const code = text.charCodeAt(i);
    // '/' = 47, '*' = 42
    if (code === 47 && i + 1 < length) {
      const next = text.charCodeAt(i + 1);
      if (next === 47) {
        let end = i + 2;
        while (end < length && text.charCodeAt(end) !== 10) end++;
        if (i > segStart) chunks.push(text.slice(segStart, i));
        chunks.push(blankSlicePreservingNewlines(text, i, end));
        i = end;
        segStart = end;
        continue;
      }
      if (next === 42) {
        const close = text.indexOf("*/", i + 2);
        const end = close === -1 ? length : close + 2;
        if (i > segStart) chunks.push(text.slice(segStart, i));
        chunks.push(blankSlicePreservingNewlines(text, i, end));
        i = end;
        segStart = end;
        continue;
      }
    }
    // '"' = 34
    if (code === 34) {
      // Java text blocks and Kotlin raw strings.
      if (i + 2 < length && text.charCodeAt(i + 1) === 34 && text.charCodeAt(i + 2) === 34) {
        const close = text.indexOf('"""', i + 3);
        const end = close === -1 ? length : close + 3;
        if (i > segStart) chunks.push(text.slice(segStart, i));
        chunks.push(blankSlicePreservingNewlines(text, i, end));
        i = end;
        segStart = end;
        continue;
      }
      let end = i + 1;
      while (end < length) {
        const c = text.charCodeAt(end);
        if (c === 92) {
          end += 2;
          continue;
        }
        if (c === 34 || c === 10) break;
        end++;
      }
      const stop = end < length && text.charCodeAt(end) === 34 ? end + 1 : end;
      if (i > segStart) chunks.push(text.slice(segStart, i));
      chunks.push(blankSlicePreservingNewlines(text, i, stop));
      i = stop;
      segStart = stop;
      continue;
    }
    // "'" = 39
    if (code === 39) {
      let end = i + 1;
      while (end < length) {
        const c = text.charCodeAt(end);
        if (c === 92) {
          end += 2;
          continue;
        }
        if (c === 39 || c === 10) break;
        end++;
      }
      const stop = end < length && text.charCodeAt(end) === 39 ? end + 1 : end;
      if (i > segStart) chunks.push(text.slice(segStart, i));
      chunks.push(blankSlicePreservingNewlines(text, i, stop));
      i = stop;
      segStart = stop;
      continue;
    }
    i++;
  }
  if (segStart === 0) return text;
  if (segStart < length) chunks.push(text.slice(segStart));
  return chunks.join("");
}

function statementStart(masked: string, brace: number): number {
  for (let i = brace - 1; i >= 0; i--) {
    const char = masked[i];
    if (char === ";" || char === "{" || char === "}") return i + 1;
  }
  return 0;
}

function findClosingParen(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

const CONTROL_FLOW_WORDS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "synchronized",
  "return",
  "new",
  "do",
  "else",
  "try",
  "assert",
  "throw",
  "super",
  "this",
  "when",
  "constructor",
]);

/** A declaration has a return type, `fun`, or a modifier before its name. */
function hasDeclarationPrefix(prefix: string): boolean {
  const trimmed = prefix.trimEnd();
  if (!trimmed) return false;
  return /(?:[A-Za-z_$][\w$]*|[.>\]])$/.test(trimmed);
}

function makeTextSymbol(name: string, kind: number): RefSymbol {
  const range: RefRange = {
    start: { line: 0, character: 0 },
    end: { line: 0, character: 0 },
  };
  return { name: cleanSymbolName(name), kind, range, selectionRange: range };
}

/**
 * Classify the header text preceding an opening brace as a named type or
 * method declaration. Control-flow blocks, lambdas, and anonymous classes are
 * ignored so the scan continues to the enclosing declaration.
 */
function classifyBlockHeader(header: string): RefSymbol | undefined {
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes("->")) return undefined;
  // `new Runnable() { ... }` and `new int[] { ... }` are expressions, not types.
  if (/\bnew\s+[\w.$]+(?:<[^>]*>)?\s*(?:\[[^\]]*\]\s*)?\(/.test(trimmed)) {
    return undefined;
  }

  const typeMatch =
    /(?:^|[\s(;])(?:class|interface|enum|record|@interface|object|trait|struct)\s+([A-Za-z_$][\w$]*)/.exec(
      trimmed,
    );
  if (typeMatch) {
    return makeTextSymbol(typeMatch[1], RefSymbolKind.Class);
  }

  // Annotations can contain parentheses, so remove them before looking for the
  // method name. String literals have already been masked.
  const cleaned = trimmed.replace(/@[\w.$]+(?:\s*\([^)]*\))?/g, " ");
  const methodRegex = /(?:^|\s)(?:fun\s+)?(`[^`]+`|[A-Za-z_$][\w$]*)\s*\(/g;
  let chosen: { name: string; openParen: number } | undefined;
  for (let match = methodRegex.exec(cleaned); match; match = methodRegex.exec(cleaned)) {
    const name = match[1];
    if (CONTROL_FLOW_WORDS.has(name)) continue;
    const nameIndex = match.index + match[0].lastIndexOf(name);
    if (!hasDeclarationPrefix(cleaned.slice(0, nameIndex))) continue;
    const openParen = cleaned.indexOf("(", nameIndex + name.length);
    if (openParen === -1) continue;
    const closeParen = findClosingParen(cleaned, openParen);
    if (closeParen === -1) continue;
    const tail = cleaned.slice(closeParen + 1).trim();
    if (
      tail &&
      !/^(?:throws\s+[\w.,\s<>?\[\]]*|:\s*[\w.,\s<>?\[\]&]*|where\s+[\w.,\s<>?\[\]&:]*|=\s*[\w.,\s<>?\[\]&]*)$/.test(
        tail,
      )
    ) {
      continue;
    }
    chosen = { name, openParen };
  }
  if (chosen) {
    return makeTextSymbol(chosen.name, RefSymbolKind.Method);
  }

  // Kotlin properties (`val name`) and Java fields do not open a block, but a
  // class body can still be the innermost block; leave those to symbol providers.
  return undefined;
}

function wordAtOffset(masked: string, offset: number): string {
  let start = Math.max(0, Math.min(offset, masked.length));
  let end = start;
  // The caret often sits just after the last character of a word.
  if (
    !/[\w$]/.test(masked[start] || "") &&
    start > 0 &&
    /[\w$]/.test(masked[start - 1])
  ) {
    start--;
  }
  while (start > 0 && /[\w$]/.test(masked[start - 1])) start--;
  while (end < masked.length && /[\w$]/.test(masked[end])) end++;
  return masked.slice(start, end);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Find a declaration whose header contains the caret but whose opening brace
 * is still ahead of it (for example the caret on `bindChatId` in
 * `void bindChatId() {`). A backwards-only scan would miss this declaration.
 */
function declarationKeywordIndex(header: string, symbolName: string): number {
  const name = cleanSymbolName(symbolName);
  const nameIndex = header.lastIndexOf(name);
  const before = nameIndex >= 0 ? header.slice(0, nameIndex) : header;
  const keywords = /\b(?:fun|def|class|interface|object|trait|val|var|record|enum)\b/g;
  let last = -1;
  for (const match of before.matchAll(keywords)) {
    last = match.index ?? last;
  }
  return last;
}

function findPendingDeclaration(
  masked: string,
  offset: number,
  language: ReferenceLanguage,
): { symbol: RefSymbol; headerStart: number } | undefined {
  const headerStart = statementStart(masked, offset);
  let blockOpen = -1;
  for (let i = offset; i < masked.length; i++) {
    const char = masked[i];
    if (char === "{") {
      blockOpen = i;
      break;
    }
    if (char === ";" || char === "}") break;
  }
  if (blockOpen === -1) return undefined;
  const header = masked.slice(headerStart, blockOpen);
  const symbol = classifyBlockHeader(header);
  if (!symbol) return undefined;
  // Kotlin/Scala properties do not end with a semicolon. When a property is
  // followed by another declaration, the forward scan can reach the next
  // declaration's brace; only accept it when the caret is at/after that
  // declaration's keyword rather than on the preceding property.
  if (language === "kotlin" || language === "scala") {
    const keywordIndex = declarationKeywordIndex(header, symbol.name);
    if (keywordIndex >= 0 && offset < headerStart + keywordIndex) {
      return undefined;
    }
  }
  return { symbol, headerStart };
}

/**
 * Detect a field/property/local variable declaration in the statement that
 * contains the caret. This covers declarations without a block body, which
 * the brace scanner cannot see.
 */
function declarationAtWord(
  masked: string,
  offset: number,
  word: string,
  kind: number,
): RefSymbol | undefined {
  if (!word) return undefined;
  const start = statementStart(masked, offset);
  let end = offset;
  while (
    end < masked.length &&
    masked[end] !== ";" &&
    masked[end] !== "{" &&
    masked[end] !== "}"
  ) {
    end++;
  }
  const statement = masked.slice(start, end);
  const escaped = escapeRegExp(word);
  // `this.run()` / `super.run()` are method calls, not field accesses.
  if (
    new RegExp(
      `(?:\\bthis|\\bsuper)\\s*\\.\\s*${escaped}\\s*\\(`,
    ).test(statement)
  ) {
    return undefined;
  }
  const property = new RegExp(`\\b(?:val|var)\\s+${escaped}\\b`).test(
    statement,
  );
  // `this.foo` / `super.foo` always refers to a field, even inside a method.
  const fieldAccess = new RegExp(
    `(?:\\bthis|\\bsuper)\\s*\\.\\s*${escaped}\\b`,
  ).test(statement);
  // A declaration has a type before the name (`Foo bar`, `Map<K, V> bar`,
  // `var bar`). Requiring it avoids mistaking `if (x == y)` or a plain field
  // read for a local variable declaration.
  const typePattern =
    `[A-Za-z_$][\\w$]*(?:\\.[\\w$]+)*(?:<[^;{}()=]*>)?(?:\\[\\s*\\])*`;
  const typedDeclaration = new RegExp(
    `(?:^|[^\\w$])${typePattern}\\s+${escaped}\\s*(?:=(?!=)|;|$)`,
  ).test(statement);
  if (!property && !fieldAccess && !typedDeclaration) return undefined;
  // `this.foo` is always a field, even when the caret is inside a method.
  return makeTextSymbol(
    word,
    fieldAccess ? RefSymbolKind.Field : kind,
  );
}

/**
 * Recognize blockless method declarations (`void run();`, Kotlin/Scala
 * expression bodies) whose declaration has no `{` for the brace scanner.
 */
function blocklessDeclarationAtWord(
  masked: string,
  offset: number,
  word: string,
  language: ReferenceLanguage,
): RefSymbol | undefined {
  const start = statementStart(masked, offset);
  let end = offset;
  const declKeywordY = /(?:fun|def|class|object|interface|trait|val|var)\b/y;
  const checkDeclKeyword = language === "kotlin" || language === "scala";
  while (end < masked.length) {
    const char = masked[end];
    if (char === ";" || char === "{" || char === "}") break;
    if (checkDeclKeyword && end > offset) {
      declKeywordY.lastIndex = end;
      if (declKeywordY.test(masked)) break;
    }
    end++;
  }
  const statement = masked.slice(start, end);
  const escaped = escapeRegExp(word);
  const match = new RegExp(`(?:^|[^\\w$])${escaped}\\s*\\(`).exec(statement);
  if (!match) return undefined;
  const wordIndex = match.index + match[0].indexOf(word);
  const before = statement.slice(0, wordIndex).trimEnd();
  if (language === "kotlin" || language === "scala") {
    // Calls such as `foo()` or `Foo.bar()` must not look like declarations.
    if (!/\b(?:fun|def)\b/.test(before)) return undefined;
  } else {
    if (!hasDeclarationPrefix(before)) return undefined;
    // `new Foo()`, `this.foo()` and `Type.foo()` are expressions, not methods.
    if (/\b(?:new|return|throw)\s*$/.test(before)) return undefined;
    if (/(?:\bthis|\bsuper)\s*\.\s*$/.test(before)) return undefined;
    if (/\.\s*$/.test(before)) return undefined;
  }
  return makeTextSymbol(word, RefSymbolKind.Method);
}

/**
 * Best-effort fallback for JVM languages when no language server provides
 * document symbols. It walks backwards over masked braces and classifies each
 * enclosing block header, producing the same outer-to-inner chain as
 * `resolveSymbolChain`. It also recognizes the declaration under the caret
 * when its opening brace is still ahead, plus field/local-variable statements
 * that have no block body.
 */
export function resolveChainFromText(
  text: string,
  offset: number,
  languageId: string,
): RefSymbol[] {
  const language = normalizeLanguage(languageId);
  if (language !== "java" && language !== "kotlin" && language !== "scala") {
    return [];
  }
  const masked = maskCodeLiterals(text);
  const start = Math.max(0, Math.min(offset, masked.length));
  const word = wordAtOffset(masked, start);
  const chain: RefSymbol[] = [];

  // If the caret is on a declaration header (name, modifier, return type) the
  // declaration's opening brace is ahead of the caret, so detect it first.
  const pending =
    word || masked[start] === "{"
      ? findPendingDeclaration(masked, start, language)
      : undefined;
  if (pending) {
    chain.push(pending.symbol);
  }

  let depth = 0;
  const scanFrom = (pending?.headerStart ?? start) - 1;
  for (let i = scanFrom; i >= 0; i--) {
    const char = masked[i];
    if (char === "}") {
      depth++;
      continue;
    }
    if (char !== "{") continue;
    if (depth > 0) {
      depth--;
      continue;
    }
    const header = masked.slice(statementStart(masked, i), i);
    const symbol = classifyBlockHeader(header);
    if (symbol) chain.push(symbol);
  }
  chain.reverse();

  // Fields and local variables do not open a block, so the brace scan alone
  // cannot see them. Attach the declaration under the caret to the innermost
  // type (field) or method (local variable).
  if (!pending && word) {
    const blockless = blocklessDeclarationAtWord(
      masked,
      start,
      word,
      language,
    );
    const innermost = chain[chain.length - 1];
    if (blockless) {
      chain.push(blockless);
    } else if (innermost) {
      const isMethod = METHOD_LIKE_KINDS.has(innermost.kind || 0);
      const declaration = declarationAtWord(
        masked,
        start,
        word,
        isMethod ? RefSymbolKind.Variable : RefSymbolKind.Field,
      );
      if (declaration) {
        // `this.field` inside a method refers to a field of the enclosing
        // type, not to a member of the method; drop the method context.
        if (declaration.kind === RefSymbolKind.Field) {
          while (
            chain.length &&
            isMemberSymbol(chain[chain.length - 1])
          ) {
            chain.pop();
          }
        }
        chain.push(declaration);
      }
    }
  }
  return chain;
}
