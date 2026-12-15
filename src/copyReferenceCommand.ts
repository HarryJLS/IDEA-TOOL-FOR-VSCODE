import * as vscode from "vscode";
import fs from "node:fs/promises";
import path from "node:path";
import {
  buildFileReference,
  buildSymbolReference,
  RefSymbol,
  ReferenceContext,
  resolveChainFromText,
  resolveSymbolChain,
} from "./copyReference";
import { isPathWithin } from "./model";

interface DefinitionTarget {
  uri: vscode.Uri;
  position: vscode.Position;
}

function toRefPosition(position: vscode.Position) {
  return { line: position.line, character: position.character };
}

function toRefRange(range: vscode.Range) {
  return {
    start: toRefPosition(range.start),
    end: toRefPosition(range.end),
  };
}

/**
 * Convert both provider result shapes into the vscode-free testable shape.
 * VS Code allows `SymbolInformation[]` as well as `DocumentSymbol[]`; the flat
 * form has no children/ranges, so its location becomes both ranges and its
 * containerName is kept for rebuilding the outer type chain.
 */
function toRefSymbol(
  symbol: vscode.DocumentSymbol | vscode.SymbolInformation,
): RefSymbol {
  if ("location" in symbol) {
    const range = toRefRange(symbol.location.range);
    return {
      name: symbol.name,
      kind: symbol.kind,
      range,
      selectionRange: range,
      children: [],
      containerName: symbol.containerName,
    };
  }
  return {
    name: symbol.name,
    detail: symbol.detail,
    kind: symbol.kind,
    range: toRefRange(symbol.range),
    selectionRange: toRefRange(symbol.selectionRange),
    children: (symbol.children || []).map(toRefSymbol),
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Language servers may still be starting when the command runs; retry once so
 * a freshly opened file does not silently fall back to a file-only reference.
 */
async function getDocumentSymbols(uri: vscode.Uri): Promise<RefSymbol[]> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const symbols = await vscode.commands.executeCommand<
        Array<vscode.DocumentSymbol | vscode.SymbolInformation>
      >("vscode.executeDocumentSymbolProvider", uri);
      if (Array.isArray(symbols) && symbols.length) {
        return symbols.map(toRefSymbol);
      }
    } catch {
      /* no symbol provider available */
    }
    if (attempt === 0) await delay(150);
  }
  return [];
}

/**
 * Resolve the declaration behind a reference under the caret. The definition
 * position is used to build the chain in the target document, which mirrors
 * IDEA's behavior of copying the referenced element rather than the call site.
 */
async function resolveDefinitionTarget(
  document: vscode.TextDocument,
  position: vscode.Position,
): Promise<DefinitionTarget | undefined> {
  try {
    const definitions = await vscode.commands.executeCommand<
      Array<vscode.Location | vscode.LocationLink>
    >("vscode.executeDefinitionProvider", document.uri, position);
    const first = definitions?.[0];
    if (!first) return undefined;
    if ("targetUri" in first) {
      return {
        uri: first.targetUri,
        position: first.targetSelectionRange?.start || first.targetRange.start,
      };
    }
    return { uri: first.uri, position: first.range.start };
  } catch {
    return undefined;
  }
}

async function openDocument(uri: vscode.Uri): Promise<vscode.TextDocument> {
  const existing = vscode.workspace.textDocuments.find(
    (document) => document.uri.toString() === uri.toString(),
  );
  // Reuse an already open document to avoid opening extra tabs in the user's
  // editor group while resolving a cross-file reference.
  if (existing) return existing;
  return vscode.workspace.openTextDocument(uri);
}

async function readTextIfPresent(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, "utf8");
  } catch {
    return undefined;
  }
}

async function isFile(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

/** Find the nearest go.mod and turn it into an import path for the package. */
async function findGoModule(
  file: string,
  workspaceRoot?: string,
): Promise<string | undefined> {
  let dir = path.dirname(file);
  while (true) {
    const mod = await readTextIfPresent(path.join(dir, "go.mod"));
    if (mod !== undefined) {
      const module = /^module\s+(\S+)/m.exec(mod)?.[1];
      if (module) {
        const relativeParts = path
          .relative(dir, path.dirname(file))
          .split(path.sep)
          .filter(Boolean);
        return [module, ...relativeParts].join("/");
      }
    }
    if (workspaceRoot && dir === workspaceRoot) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    if (workspaceRoot && !isPathWithin(parent, workspaceRoot)) break;
    dir = parent;
  }
  return undefined;
}

function parseCargoPackageName(text: string): string | undefined {
  const packageSection =
    /(?:^|\n)\s*\[package\][^\n]*\n([\s\S]*?)(?=\n\s*\[|$)/.exec(text);
  if (packageSection) {
    const name = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(packageSection[1]);
    if (name) return name[1];
  }
  // Workspace packages can inherit the crate name from [workspace.package].
  const workspaceSection =
    /(?:^|\n)\s*\[workspace\.package\][^\n]*\n([\s\S]*?)(?=\n\s*\[|$)/.exec(
      text,
    );
  return workspaceSection
    ? /^\s*name\s*=\s*["']([^"']+)["']/m.exec(workspaceSection[1])?.[1]
    : undefined;
}

/** Find the owning Cargo.toml so Rust references can use crate/package names. */
async function findCargoPackage(
  file: string,
  workspaceRoot?: string,
): Promise<{ dir: string; name: string } | undefined> {
  let dir = path.dirname(file);
  while (true) {
    const manifest = await readTextIfPresent(path.join(dir, "Cargo.toml"));
    if (manifest !== undefined) {
      const name = parseCargoPackageName(manifest);
      if (name) return { dir, name };
    }
    if (workspaceRoot && dir === workspaceRoot) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    if (workspaceRoot && !isPathWithin(parent, workspaceRoot)) break;
    dir = parent;
  }
  return undefined;
}

/**
 * Resolve a dotted Python module from `__init__.py` packages. When the file is
 * not part of a package, fall back to the path relative to the workspace root
 * while dropping conventional source-root directories.
 */
async function findPythonModule(
  file: string,
  workspaceRoot?: string,
): Promise<string | undefined> {
  const segments: string[] = [];
  let dir = path.dirname(file);
  let foundPackage = false;
  while (
    (await isFile(path.join(dir, "__init__.py"))) ||
    (await isFile(path.join(dir, "__init__.pyi")))
  ) {
    foundPackage = true;
    segments.unshift(path.basename(dir));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    if (workspaceRoot && !isPathWithin(parent, workspaceRoot)) break;
    dir = parent;
  }

  const moduleName = path
    .basename(file)
    .replace(/\.(?:pyi?|pyw)$/i, "");
  if (moduleName && moduleName !== "__init__") segments.push(moduleName);

  if (!foundPackage && workspaceRoot && isPathWithin(file, workspaceRoot)) {
    const relative = path
      .relative(workspaceRoot, path.dirname(file))
      .split(path.sep)
      .filter(Boolean);
    while (
      relative.length &&
      ["src", "lib", "app", "python", "source", "sources"].includes(
        relative[0],
      )
    ) {
      relative.shift();
    }
    if (relative.length) segments.unshift(...relative);
  }
  return segments.join(".") || undefined;
}

/** Gather file-system context that cannot be derived from the document text. */
async function buildReferenceContext(
  document: vscode.TextDocument,
): Promise<ReferenceContext> {
  const workspaceRoot = vscode.workspace.getWorkspaceFolder(document.uri)?.uri
    .fsPath;
  const context: ReferenceContext = {
    languageId: document.languageId,
    filePath: document.uri.fsPath,
    documentText: document.getText(),
    workspaceRoot,
  };
  if (document.uri.scheme !== "file") return context;

  if (document.languageId === "go") {
    context.goModule = await findGoModule(document.uri.fsPath, workspaceRoot);
  }
  if (document.languageId === "rust") {
    const cargo = await findCargoPackage(
      document.uri.fsPath,
      workspaceRoot,
    );
    if (cargo) {
      context.cargoDir = cargo.dir;
      context.cargoPackage = cargo.name;
    }
  }
  if (document.languageId === "python") {
    context.pythonModule = await findPythonModule(
      document.uri.fsPath,
      workspaceRoot,
    );
  }
  return context;
}

/**
 * Copy an IDEA-style qualified reference for the symbol under the caret.
 * Returns the copied text so callers can show a confirmation message.
 */
let copyReferenceGeneration = 0;

export async function copyReferenceAt(
  editor: vscode.TextEditor,
): Promise<string> {
  // Only the most recent invocation may commit its result; a slower earlier
  // request must not overwrite the clipboard after a newer one.
  const generation = ++copyReferenceGeneration;
  const document = editor.document;
  const caret = editor.selection.isEmpty
    ? editor.selection.active
    : editor.selection.start;
  let targetDocument = document;
  let anchor = caret;
  let chain: RefSymbol[] = [];
  let resolvedByDefinition = false;

  // If the caret is on a word, treat it as a reference first. This makes a
  // method call copy the callee declaration instead of the enclosing method.
  if (document.getWordRangeAtPosition(caret)) {
    const definition = await resolveDefinitionTarget(document, caret);
    if (definition) {
      resolvedByDefinition = true;
      try {
        targetDocument = await openDocument(definition.uri);
        anchor = definition.position;
      } catch {
        // Definition targets can point at binary/read-only sources that cannot
        // be opened as text; fall back to the current document.
        targetDocument = document;
        anchor = caret;
        resolvedByDefinition = false;
      }
      // Build the chain in the target document so cross-file references use
      // the target package/module and symbol containers.
      chain = resolveSymbolChain(
        await getDocumentSymbols(definition.uri),
        toRefPosition(definition.position),
      );
    }
  }

  // Without a definition hit, use the symbols that enclose the caret. This is
  // what happens when the caret is on a declaration name or on whitespace
  // inside a method body.
  if (!chain.length && !resolvedByDefinition) {
    chain = resolveSymbolChain(
      await getDocumentSymbols(document.uri),
      toRefPosition(caret),
    );
  }

  // A language server can be absent (for example Java without JDT). Fall back
  // to a lightweight brace scan for JVM languages so the command still works.
  if (!chain.length) {
    chain = resolveChainFromText(
      targetDocument.getText(),
      targetDocument.offsetAt(anchor),
      targetDocument.languageId,
    );
  }

  const context = await buildReferenceContext(targetDocument);
  const reference = chain.length
    ? buildSymbolReference(chain, context)
    : buildFileReference(context);
  if (!reference) {
    throw new Error("当前光标处没有可复制的符号引用");
  }

  if (generation === copyReferenceGeneration) {
    await vscode.env.clipboard.writeText(reference);
    void vscode.window.showInformationMessage(`已复制引用：${reference}`);
  }
  return reference;
}
