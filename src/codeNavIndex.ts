import path from "node:path";
import {
  EventPublishCall,
  FileNavData,
  JavaSqlCall,
  MethodDecl,
  parseNavFile,
  SuperTypeRef,
  TextSpan,
  TypeDecl,
  TypeRef,
  XmlMapperData,
  XmlMapperStatement,
} from "./codeNavParsers";

export const CODE_NAV_FILE_GLOB = "**/*.{java,xml,kt,kts,ts,tsx,mts,cts,rs}";
export const CODE_NAV_EXCLUDED_DIRECTORIES = new Set([
  ".git",
  ".idea",
  "node_modules",
  "vendor",
  "target",
  "dist",
  "build",
  "out",
  ".gradle",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  ".nuxt",
  "coverage",
  ".turbo",
  ".cache",
]);

export type NavIconKind =
  | "implemented"
  | "implementing"
  | "overridden"
  | "overriding"
  | "mybatis-xml"
  | "mybatis-java"
  | "event-pub"
  | "event-sub";

export interface NavTarget {
  file: string;
  span: TextSpan;
  label: string;
  detail: string;
  category: NavIconKind;
}

export interface NavGroup {
  kind: NavIconKind;
  title: string;
  shortLabel: string;
  targets: NavTarget[];
}

export interface LineNavMarker {
  line: number;
  anchorSpan: TextSpan;
  primaryKind: NavIconKind;
  groups: NavGroup[];
}

export interface NavIndexFile {
  file: string;
  root: string;
}

export interface NavScanToken {
  readonly isCancellationRequested: boolean;
}

export interface NavIndexSource {
  listFiles(limit: number, token: NavScanToken): Promise<NavIndexFile[]>;
  readFile(file: string, cachedVersion?: string): Promise<{ version: string; text?: string }>;
}

interface CacheEntry {
  version: string;
  root: string;
  data: FileNavData;
}

interface IndexedType {
  file: string;
  language: FileNavData["language"];
  packageName: string;
  wildcardImports: string[];
  decl: TypeDecl;
}

interface IndexedXmlMapper {
  file: string;
  data: XmlMapperData;
}

interface IndexedEventListener {
  file: string;
  containerName: string;
  methodName: string;
  span: TextSpan;
  eventType: TypeRef;
  packageName: string;
  wildcardImports: string[];
}

interface IndexedEventPublish {
  file: string;
  call: EventPublishCall;
  packageName: string;
  wildcardImports: string[];
}

interface RootGraph {
  types: IndexedType[];
  typesByQualified: Map<string, IndexedType[]>;
  typesBySimple: Map<string, IndexedType[]>;
  directChildren: Map<IndexedType, IndexedType[]>;
  directParents: Map<IndexedType, Array<{ parent: IndexedType; relation: "extends" | "implements" }>>;
  xmlMappers: IndexedXmlMapper[];
  xmlByNamespace: Map<string, IndexedXmlMapper[]>;
  xmlBySimpleNs: Map<string, IndexedXmlMapper[]>;
  xmlStatementsById: Map<string, Array<{ mapper: IndexedXmlMapper; stmt: XmlMapperStatement }>>;
  xmlSymbolsByKey: Map<string, NavTarget[]>;
  sqlCallsByNsAndId: Map<string, Array<{ file: string; call: JavaSqlCall }>>;
  sqlCallsBySimpleNsAndId: Map<string, Array<{ file: string; call: JavaSqlCall }>>;
  sqlCallsUnqualifiedById: Map<string, Array<{ file: string; call: JavaSqlCall }>>;
  eventListeners: IndexedEventListener[];
  eventListenersByQualified: Map<string, IndexedEventListener[]>;
  eventListenersBySimple: Map<string, IndexedEventListener[]>;
  eventPublishes: IndexedEventPublish[];
  eventPublishesByQualified: Map<string, IndexedEventPublish[]>;
  eventPublishesBySimple: Map<string, IndexedEventPublish[]>;
}

const ICON_PRIORITY: Record<NavIconKind, number> = {
  "mybatis-xml": 1,
  "mybatis-java": 1,
  "event-pub": 2,
  "event-sub": 2,
  implemented: 3,
  overridden: 3,
  implementing: 4,
  overriding: 4,
};

function pushMap<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  list.push(value);
}

function simpleNameOf(qualified: string): string {
  const dot = qualified.lastIndexOf(".");
  return dot === -1 ? qualified : qualified.slice(dot + 1);
}

function packageOf(qualified: string): string {
  const dot = qualified.lastIndexOf(".");
  return dot === -1 ? "" : qualified.slice(0, dot);
}

function isSameLanguageFamily(a: FileNavData["language"], b: FileNavData["language"]): boolean {
  if (a === b) return true;
  if ((a === "java" && b === "kotlin") || (a === "kotlin" && b === "java")) return true;
  return false;
}

function spanContains(span: TextSpan, line: number, character: number): boolean {
  return span.line === line && character >= span.startCol && character <= span.endCol;
}

function dedupeTargets(targets: NavTarget[], excludeFile?: string, excludeLine?: number): NavTarget[] {
  const seen = new Set<string>();
  const out: NavTarget[] = [];
  for (const t of targets) {
    if (excludeFile && t.file === excludeFile && excludeLine !== undefined && t.span.line === excludeLine) {
      continue;
    }
    const key = `${t.file}:${t.span.line}:${t.span.startCol}:${t.category}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

function resolveSuperTypes(
  child: IndexedType,
  sup: SuperTypeRef,
  typesByQualified: Map<string, IndexedType[]>,
  typesBySimple: Map<string, IndexedType[]>,
): IndexedType[] {
  const matchesLanguage = (candidate: IndexedType) =>
    candidate !== child && isSameLanguageFamily(child.language, candidate.language) && candidate.decl.kind !== "impl";

  // 1. Exact qualified name match
  const exact = (typesByQualified.get(sup.qualifiedName) || []).filter(matchesLanguage);
  if (exact.length > 0) return exact;

  // 2. Wildcard imports (Java/Kotlin)
  if (!sup.rawName.includes(".") && child.wildcardImports.length > 0) {
    const found: IndexedType[] = [];
    for (const pkg of child.wildcardImports) {
      const hit = (typesByQualified.get(`${pkg}.${sup.simpleName}`) || []).filter(matchesLanguage);
      found.push(...hit);
    }
    if (found.length > 0) return found;
  }

  // 3. Fallback to simple name within same language family (TS, Rust, or unresolved Java wildcard)
  const bySimple = (typesBySimple.get(sup.simpleName) || []).filter(matchesLanguage);
  if (bySimple.length === 1) return bySimple;
  // For TS/Rust without package namespaces, or if multiple exist in same package
  if (child.language === "typescript" || child.language === "rust") {
    return bySimple;
  }
  if (child.packageName) {
    const samePkg = bySimple.filter((c) => c.packageName === child.packageName);
    if (samePkg.length > 0) return samePkg;
  }
  return [];
}

function buildRootGraph(entries: CacheEntry[]): RootGraph {
  const types: IndexedType[] = [];
  const typesByQualified = new Map<string, IndexedType[]>();
  const typesBySimple = new Map<string, IndexedType[]>();
  const xmlMappers: IndexedXmlMapper[] = [];
  const xmlByNamespace = new Map<string, IndexedXmlMapper[]>();
  const xmlBySimpleNs = new Map<string, IndexedXmlMapper[]>();
  const xmlStatementsById = new Map<string, Array<{ mapper: IndexedXmlMapper; stmt: XmlMapperStatement }>>();
  const xmlSymbolsByKey = new Map<string, NavTarget[]>();
  const sqlCallsByNsAndId = new Map<string, Array<{ file: string; call: JavaSqlCall }>>();
  const sqlCallsBySimpleNsAndId = new Map<string, Array<{ file: string; call: JavaSqlCall }>>();
  const sqlCallsUnqualifiedById = new Map<string, Array<{ file: string; call: JavaSqlCall }>>();
  const eventListeners: IndexedEventListener[] = [];
  const eventListenersByQualified = new Map<string, IndexedEventListener[]>();
  const eventListenersBySimple = new Map<string, IndexedEventListener[]>();
  const eventPublishes: IndexedEventPublish[] = [];
  const eventPublishesByQualified = new Map<string, IndexedEventPublish[]>();
  const eventPublishesBySimple = new Map<string, IndexedEventPublish[]>();

  for (const entry of entries) {
    const data = entry.data;
    for (const decl of data.types) {
      const idxType: IndexedType = {
        file: data.file,
        language: data.language,
        packageName: data.packageName,
        wildcardImports: data.wildcardImports,
        decl,
      };
      types.push(idxType);
      if (decl.kind !== "impl") {
        pushMap(typesByQualified, decl.qualifiedName, idxType);
        pushMap(typesBySimple, decl.name, idxType);
      }

      for (const method of decl.methods) {
        for (const ev of method.listenedEvents) {
          const listener: IndexedEventListener = {
            file: data.file,
            containerName: decl.name,
            methodName: method.name,
            span: method.span,
            eventType: ev,
            packageName: data.packageName,
            wildcardImports: data.wildcardImports,
          };
          eventListeners.push(listener);
          pushMap(eventListenersByQualified, ev.qualifiedName, listener);
          pushMap(eventListenersBySimple, ev.simpleName, listener);
        }
      }
    }

    for (const pub of data.eventPublishes) {
      const idxPub: IndexedEventPublish = {
        file: data.file,
        call: pub,
        packageName: data.packageName,
        wildcardImports: data.wildcardImports,
      };
      eventPublishes.push(idxPub);
      pushMap(eventPublishesByQualified, pub.eventType.qualifiedName, idxPub);
      pushMap(eventPublishesBySimple, pub.eventType.simpleName, idxPub);
    }

    for (const call of data.sqlCalls) {
      if (call.namespace) {
        pushMap(sqlCallsByNsAndId, `${call.namespace}#${call.statementId}`, { file: data.file, call });
        pushMap(sqlCallsBySimpleNsAndId, `${simpleNameOf(call.namespace)}#${call.statementId}`, {
          file: data.file,
          call,
        });
      } else {
        pushMap(sqlCallsUnqualifiedById, call.statementId, { file: data.file, call });
      }
    }

    if (data.xmlMapper) {
      const xm: IndexedXmlMapper = { file: data.file, data: data.xmlMapper };
      xmlMappers.push(xm);
      if (data.xmlMapper.namespace) {
        pushMap(xmlByNamespace, data.xmlMapper.namespace, xm);
        pushMap(xmlBySimpleNs, simpleNameOf(data.xmlMapper.namespace), xm);
      }
      const baseName = path.basename(data.file);
      for (const stmt of data.xmlMapper.statements) {
        pushMap(xmlStatementsById, stmt.id, { mapper: xm, stmt });
      }
      for (const sym of data.xmlMapper.symbols) {
        const key = `${sym.kind}#${data.xmlMapper.namespace}#${sym.id}`;
        pushMap(xmlSymbolsByKey, key, {
          file: data.file,
          span: sym.span,
          label: `${baseName} <${sym.kind === "fragment" ? "sql" : sym.kind} id="${sym.id}">`,
          detail: data.xmlMapper.dialect === "ibatis" ? "iBatis XML" : "MyBatis XML",
          category: "mybatis-xml",
        });
      }
    }
  }

  // Build inheritance edges
  const directChildren = new Map<IndexedType, IndexedType[]>();
  const directParents = new Map<IndexedType, Array<{ parent: IndexedType; relation: "extends" | "implements" }>>();

  for (const child of types) {
    for (const sup of child.decl.supers) {
      const parents = resolveSuperTypes(child, sup, typesByQualified, typesBySimple);
      for (const parent of parents) {
        pushMap(directChildren, parent, child);
        pushMap(directParents, child, { parent, relation: sup.relation });
      }
    }
  }

  return {
    types,
    typesByQualified,
    typesBySimple,
    directChildren,
    directParents,
    xmlMappers,
    xmlByNamespace,
    xmlBySimpleNs,
    xmlStatementsById,
    xmlSymbolsByKey,
    sqlCallsByNsAndId,
    sqlCallsBySimpleNsAndId,
    sqlCallsUnqualifiedById,
    eventListeners,
    eventListenersByQualified,
    eventListenersBySimple,
    eventPublishes,
    eventPublishesByQualified,
    eventPublishesBySimple,
  };
}

function collectDescendants(graph: RootGraph, root: IndexedType): IndexedType[] {
  const visited = new Set<IndexedType>([root]);
  const queue: IndexedType[] = [...(graph.directChildren.get(root) || [])];
  const result: IndexedType[] = [];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    result.push(cur);
    const next = graph.directChildren.get(cur);
    if (next) queue.push(...next);
  }
  return result;
}

function collectAncestors(graph: RootGraph, root: IndexedType): IndexedType[] {
  const visited = new Set<IndexedType>([root]);
  const queue: IndexedType[] = (graph.directParents.get(root) || []).map((p) => p.parent);
  const result: IndexedType[] = [];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    result.push(cur);
    const next = graph.directParents.get(cur);
    if (next) {
      for (const p of next) queue.push(p.parent);
    }
  }
  return result;
}

function methodsMatch(
  lang: FileNavData["language"],
  a: MethodDecl,
  b: MethodDecl,
): boolean {
  if (a.name !== b.name) return false;
  if (a.isStatic || b.isStatic || a.isPrivate || b.isPrivate) return false;
  // Java and Kotlin support overloading by parameter count; Rust and TS do not overload runtime methods
  if (lang === "java" || lang === "kotlin") {
    return a.arity === b.arity;
  }
  return true;
}

function resolveTypeRefToIndexedTypes(
  graph: RootGraph,
  ref: TypeRef,
  wildcardImports: string[],
): IndexedType[] {
  const exact = graph.typesByQualified.get(ref.qualifiedName);
  if (exact && exact.length > 0) return exact;
  if (!ref.rawName.includes(".") && wildcardImports.length > 0) {
    const found: IndexedType[] = [];
    for (const pkg of wildcardImports) {
      const hit = graph.typesByQualified.get(`${pkg}.${ref.simpleName}`);
      if (hit) found.push(...hit);
    }
    if (found.length > 0) return found;
  }
  const bySimple = graph.typesBySimple.get(ref.simpleName);
  if (bySimple && bySimple.length === 1) return bySimple;
  return [];
}

function eventTypesCompatible(
  a: TypeRef,
  aWildcards: string[],
  b: TypeRef,
  bWildcards: string[],
): boolean {
  if (a.qualifiedName === b.qualifiedName) return true;
  if (a.simpleName !== b.simpleName) return false;
  // If both resolved to explicit different packages (neither via wildcard), avoid false cross-package match
  const pkgA = packageOf(a.qualifiedName);
  const pkgB = packageOf(b.qualifiedName);
  if (!pkgA || !pkgB) return true;
  if (aWildcards.includes(pkgB) || bWildcards.includes(pkgA)) return true;
  // If one had no explicit import and fell back to its own package, allow match only if one file has wildcard imports
  if (aWildcards.length > 0 || bWildcards.length > 0) return true;
  return false;
}

function findMatchingEventListeners(
  graph: RootGraph,
  pub: EventPublishCall,
  wildcardImports: string[],
): NavTarget[] {
  const candidateRefs: Array<{ ref: TypeRef; wildcards: string[] }> = [{ ref: pub.eventType, wildcards: wildcardImports }];

  // Also include supertypes of the published event (publishing SubEvent triggers Listener<BaseEvent>)
  const resolvedTypes = resolveTypeRefToIndexedTypes(graph, pub.eventType, wildcardImports);
  for (const t of resolvedTypes) {
    for (const anc of collectAncestors(graph, t)) {
      candidateRefs.push({
        ref: { rawName: anc.decl.name, qualifiedName: anc.decl.qualifiedName, simpleName: anc.decl.name },
        wildcards: anc.wildcardImports,
      });
    }
  }

  const targets: NavTarget[] = [];
  for (const cand of candidateRefs) {
    const exact = graph.eventListenersByQualified.get(cand.ref.qualifiedName) || [];
    for (const l of exact) {
      targets.push({
        file: l.file,
        span: l.span,
        label: `${l.containerName}.${l.methodName}()`,
        detail: `监听 ${l.eventType.simpleName}`,
        category: "event-pub",
      });
    }
    const bySimple = graph.eventListenersBySimple.get(cand.ref.simpleName) || [];
    for (const l of bySimple) {
      if (eventTypesCompatible(cand.ref, cand.wildcards, l.eventType, l.wildcardImports)) {
        targets.push({
          file: l.file,
          span: l.span,
          label: `${l.containerName}.${l.methodName}()`,
          detail: `监听 ${l.eventType.simpleName}`,
          category: "event-pub",
        });
      }
    }
  }
  return targets;
}

function findMatchingEventPublishers(
  graph: RootGraph,
  eventType: TypeRef,
  wildcardImports: string[],
): NavTarget[] {
  const candidateRefs: Array<{ ref: TypeRef; wildcards: string[] }> = [{ ref: eventType, wildcards: wildcardImports }];

  // Also include subtypes of the listened event (Listener<BaseEvent> receives SubEvent publishers)
  const resolvedTypes = resolveTypeRefToIndexedTypes(graph, eventType, wildcardImports);
  for (const t of resolvedTypes) {
    for (const desc of collectDescendants(graph, t)) {
      candidateRefs.push({
        ref: { rawName: desc.decl.name, qualifiedName: desc.decl.qualifiedName, simpleName: desc.decl.name },
        wildcards: desc.wildcardImports,
      });
    }
  }

  const targets: NavTarget[] = [];
  for (const cand of candidateRefs) {
    const exact = graph.eventPublishesByQualified.get(cand.ref.qualifiedName) || [];
    for (const p of exact) {
      targets.push({
        file: p.file,
        span: p.call.span,
        label: `${p.call.containerName}.${p.call.enclosingMethod}()`,
        detail: `${p.call.callMethod}(${p.call.eventType.simpleName})`,
        category: "event-sub",
      });
    }
    const bySimple = graph.eventPublishesBySimple.get(cand.ref.simpleName) || [];
    for (const p of bySimple) {
      if (eventTypesCompatible(cand.ref, cand.wildcards, p.call.eventType, p.wildcardImports)) {
        targets.push({
          file: p.file,
          span: p.call.span,
          label: `${p.call.containerName}.${p.call.enclosingMethod}()`,
          detail: `${p.call.callMethod}(${p.call.eventType.simpleName})`,
          category: "event-sub",
        });
      }
    }
  }
  return targets;
}

function findMatchingXmlMappersForType(graph: RootGraph, idxType: IndexedType): IndexedXmlMapper[] {
  const out: IndexedXmlMapper[] = [];
  const exact = graph.xmlByNamespace.get(idxType.decl.qualifiedName);
  if (exact) out.push(...exact);
  // iBatis 2 often uses unqualified simple class name as <sqlMap namespace="UserDAO">
  const bySimple = graph.xmlByNamespace.get(idxType.decl.name);
  if (bySimple) {
    for (const xm of bySimple) {
      if (xm.data.dialect === "ibatis" && !out.includes(xm)) out.push(xm);
    }
  }
  return out;
}

function findMatchingJavaTypesForXml(graph: RootGraph, xm: IndexedXmlMapper): IndexedType[] {
  if (!xm.data.namespace) return [];
  const exact = (graph.typesByQualified.get(xm.data.namespace) || []).filter(
    (t) => t.language === "java" || t.language === "kotlin",
  );
  if (exact.length > 0) return exact;
  if (xm.data.dialect === "ibatis" && !xm.data.namespace.includes(".")) {
    return (graph.typesBySimple.get(xm.data.namespace) || []).filter(
      (t) => t.language === "java" || t.language === "kotlin",
    );
  }
  return [];
}

function findXmlStatementsForSqlCall(graph: RootGraph, call: JavaSqlCall): NavTarget[] {
  const targets: NavTarget[] = [];
  const addMatch = (xm: IndexedXmlMapper, stmt: XmlMapperStatement) => {
    const labelPrefix = xm.data.dialect === "ibatis" ? "iBatis XML" : "MyBatis XML";
    targets.push({
      file: xm.file,
      span: stmt.span,
      label: `${path.basename(xm.file)} <${stmt.tag} id="${stmt.id}">`,
      detail: `${labelPrefix} · ${xm.data.namespace || "(default)"}`,
      category: "mybatis-xml",
    });
  };

  if (call.namespace) {
    const exactMappers = graph.xmlByNamespace.get(call.namespace) || [];
    for (const xm of exactMappers) {
      for (const stmt of xm.data.statements) {
        if (stmt.id === call.statementId) addMatch(xm, stmt);
      }
    }
    if (targets.length === 0) {
      const simpleMappers = graph.xmlBySimpleNs.get(simpleNameOf(call.namespace)) || [];
      for (const xm of simpleMappers) {
        for (const stmt of xm.data.statements) {
          if (stmt.id === call.statementId) addMatch(xm, stmt);
        }
      }
    }
  } else {
    const matches = graph.xmlStatementsById.get(call.statementId) || [];
    // For unqualified statement id, match if unique or iBatis
    if (matches.length === 1 || matches.every((m) => m.mapper.data.dialect === "ibatis")) {
      for (const m of matches) addMatch(m.mapper, m.stmt);
    }
  }
  return targets;
}

export class CodeNavIndex {
  private cache = new Map<string, CacheEntry>();
  private rootGraphs = new Map<string, RootGraph>();
  private dirtyRoots = new Set<string>();

  clear(): void {
    this.cache.clear();
    this.rootGraphs.clear();
    this.dirtyRoots.clear();
  }

  hasFiles(): boolean {
    return this.cache.size > 0;
  }

  fileCount(): number {
    return this.cache.size;
  }

  /** Directly upsert parsed content (used for incremental edits and tests). */
  upsertFile(file: string, root: string, version: string, text: string): void {
    const prev = this.cache.get(file);
    if (prev && prev.version === version && prev.root === root) return;
    const data = parseNavFile(file, text);
    this.cache.set(file, { version, root, data });
    if (prev && prev.root !== root) this.dirtyRoots.add(prev.root);
    this.dirtyRoots.add(root);
  }

  removeFile(file: string): void {
    const prev = this.cache.get(file);
    if (!prev) return;
    this.cache.delete(file);
    this.dirtyRoots.add(prev.root);
  }

  async scan(source: NavIndexSource, token: NavScanToken, maxFiles = 20_000): Promise<number> {
    if (token.isCancellationRequested) return this.cache.size;
    const listed = await source.listFiles(maxFiles, token);
    if (token.isCancellationRequested) return this.cache.size;

    const unique = [...new Map(listed.map((item) => [item.file, item])).values()].slice(0, maxFiles);
    const nextCache = new Map<string, CacheEntry>();
    let cursor = 0;
    let parsedSinceYield = 0;
    const concurrency = Math.min(24, unique.length);

    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (cursor < unique.length) {
          if (token.isCancellationRequested) return;
          const { file, root } = unique[cursor++];
          const cached = this.cache.get(file);
          try {
            const snap = await source.readFile(file, cached?.version);
            if (token.isCancellationRequested) return;
            let data: FileNavData;
            if (snap.text === undefined && cached && cached.version === snap.version) {
              data = cached.data;
            } else {
              data = parseNavFile(file, snap.text ?? "");
              if (++parsedSinceYield >= 128) {
                parsedSinceYield = 0;
                await new Promise<void>((resolve) => setImmediate(resolve));
              }
            }
            nextCache.set(file, { version: snap.version, root, data });
          } catch {
            // Skip unreadable or oversized files silently
          }
        }
      }),
    );

    if (token.isCancellationRequested) return this.cache.size;
    this.cache = nextCache;
    this.rootGraphs.clear();
    this.dirtyRoots.clear();
    return this.cache.size;
  }

  private getRootGraph(root: string): RootGraph {
    let graph = this.rootGraphs.get(root);
    if (!graph || this.dirtyRoots.has(root)) {
      const entries: CacheEntry[] = [];
      for (const entry of this.cache.values()) {
        if (entry.root === root) entries.push(entry);
      }
      graph = buildRootGraph(entries);
      this.rootGraphs.set(root, graph);
      this.dirtyRoots.delete(root);
    }
    return graph;
  }

  resolveFileMarkers(file: string): LineNavMarker[] {
    const entry = this.cache.get(file);
    if (!entry) return [];
    const graph = this.getRootGraph(entry.root);
    const data = entry.data;

    const lineMap = new Map<number, { anchorSpan: TextSpan; groups: NavGroup[] }>();
    const addGroup = (span: TextSpan, group: NavGroup) => {
      const cleaned = dedupeTargets(group.targets, file, span.line);
      if (cleaned.length === 0) return;
      const g: NavGroup = { ...group, targets: cleaned };
      let bucket = lineMap.get(span.line);
      if (!bucket) {
        bucket = { anchorSpan: span, groups: [] };
        lineMap.set(span.line, bucket);
      }
      const existing = bucket.groups.find((item) => item.kind === g.kind);
      if (existing) {
        existing.targets = dedupeTargets([...existing.targets, ...g.targets], file, span.line);
        existing.shortLabel = formatShortLabel(existing.kind, existing.targets.length, g.title);
      } else {
        bucket.groups.push({
          ...g,
          shortLabel: formatShortLabel(g.kind, g.targets.length, g.title),
        });
      }
    };

    // 1. Source language types, methods, MyBatis/iBatis Mapper links, Event Listeners
    const fileTypes = graph.types.filter((t) => t.file === file);
    for (const idxType of fileTypes) {
      const decl = idxType.decl;

      // 1a. Type-level downward (implementations / subclasses)
      if (decl.kind !== "impl") {
        const descendants = collectDescendants(graph, idxType);
        if (descendants.length > 0) {
          const isIface = decl.kind === "interface" || decl.kind === "trait";
          const kind: NavIconKind = isIface ? "implemented" : "overridden";
          addGroup(decl.span, {
            kind,
            title: isIface ? "实现类" : "子类",
            shortLabel: "",
            targets: descendants.map((d) => ({
              file: d.file,
              span: d.decl.span,
              label: d.decl.kind === "impl" ? d.decl.name : d.decl.qualifiedName,
              detail: isIface ? "实现类" : "子类",
              category: kind,
            })),
          });
        }
      }

      // 1b. Type-level upward (implemented interfaces / extended superclass)
      const directParents = graph.directParents.get(idxType) || [];
      if (directParents.length > 0) {
        const ifaceParents = directParents.filter(
          (p) => p.parent.decl.kind === "interface" || p.parent.decl.kind === "trait",
        );
        const classParents = directParents.filter(
          (p) => p.parent.decl.kind !== "interface" && p.parent.decl.kind !== "trait",
        );
        if (ifaceParents.length > 0) {
          addGroup(decl.span, {
            kind: "implementing",
            title: "实现的接口",
            shortLabel: "",
            targets: ifaceParents.map((p) => ({
              file: p.parent.file,
              span: p.parent.decl.span,
              label: p.parent.decl.qualifiedName,
              detail: "接口定义",
              category: "implementing",
            })),
          });
        }
        if (classParents.length > 0) {
          addGroup(decl.span, {
            kind: "overriding",
            title: "继承的父类",
            shortLabel: "",
            targets: classParents.map((p) => ({
              file: p.parent.file,
              span: p.parent.decl.span,
              label: p.parent.decl.qualifiedName,
              detail: "父类定义",
              category: "overriding",
            })),
          });
        }
      }

      // 1c. MyBatis / iBatis Mapper Type -> XML
      const directXmlMappers = findMatchingXmlMappersForType(graph, idxType);
      const descendantTypes = decl.kind !== "impl" ? collectDescendants(graph, idxType) : [];
      const inheritedXmlMappers: IndexedXmlMapper[] = [];
      for (const desc of descendantTypes) {
        for (const xm of findMatchingXmlMappersForType(graph, desc)) {
          if (!directXmlMappers.includes(xm) && !inheritedXmlMappers.includes(xm)) {
            inheritedXmlMappers.push(xm);
          }
        }
      }

      if (directXmlMappers.length > 0) {
        const dialectTitle = directXmlMappers.some((x) => x.data.dialect === "ibatis")
          ? "iBatis XML"
          : "MyBatis XML";
        addGroup(decl.span, {
          kind: "mybatis-xml",
          title: dialectTitle,
          shortLabel: "",
          targets: directXmlMappers.map((xm) => ({
            file: xm.file,
            span: xm.data.namespaceSimpleSpan,
            label: `${path.basename(xm.file)} (${xm.data.namespace})`,
            detail: xm.data.dialect === "ibatis" ? "iBatis <sqlMap>" : "MyBatis <mapper>",
            category: "mybatis-xml",
          })),
        });
      }

      // 1d. Method-level markers
      const ancestors = collectAncestors(graph, idxType);
      const allRelevantXml = [...directXmlMappers, ...inheritedXmlMappers];

      for (const method of decl.methods) {
        // Method downward (implemented / overridden in descendants)
        if (decl.kind !== "impl" && !method.isStatic && !method.isPrivate && descendantTypes.length > 0) {
          const implTargets: NavTarget[] = [];
          const isAbstractOrIface =
            decl.kind === "interface" || decl.kind === "trait" || method.isAbstract;
          const kind: NavIconKind = isAbstractOrIface ? "implemented" : "overridden";
          for (const desc of descendantTypes) {
            for (const dm of desc.decl.methods) {
              if (methodsMatch(idxType.language, method, dm)) {
                implTargets.push({
                  file: desc.file,
                  span: dm.span,
                  label: `${desc.decl.name}.${dm.name}()`,
                  detail: isAbstractOrIface ? "实现方法" : "重写方法",
                  category: kind,
                });
              }
            }
          }
          if (implTargets.length > 0) {
            addGroup(method.span, {
              kind,
              title: isAbstractOrIface ? "实现方法" : "子类重写",
              shortLabel: "",
              targets: implTargets,
            });
          }
        }

        // Method upward (implements / overrides ancestor method)
        if (!method.isStatic && !method.isPrivate && ancestors.length > 0) {
          const superIfaceTargets: NavTarget[] = [];
          const superClassTargets: NavTarget[] = [];
          for (const anc of ancestors) {
            for (const am of anc.decl.methods) {
              if (methodsMatch(idxType.language, method, am)) {
                const isIfaceOrAbstract =
                  anc.decl.kind === "interface" || anc.decl.kind === "trait" || am.isAbstract;
                if (isIfaceOrAbstract) {
                  superIfaceTargets.push({
                    file: anc.file,
                    span: am.span,
                    label: `${anc.decl.name}.${am.name}()`,
                    detail: "接口 / 抽象方法",
                    category: "implementing",
                  });
                } else {
                  superClassTargets.push({
                    file: anc.file,
                    span: am.span,
                    label: `${anc.decl.name}.${am.name}()`,
                    detail: "父类方法",
                    category: "overriding",
                  });
                }
              }
            }
          }
          if (superIfaceTargets.length > 0) {
            addGroup(method.span, {
              kind: "implementing",
              title: "实现的接口方法",
              shortLabel: "",
              targets: superIfaceTargets,
            });
          } else if (superClassTargets.length > 0) {
            addGroup(method.span, {
              kind: "overriding",
              title: "重写的父类方法",
              shortLabel: "",
              targets: superClassTargets,
            });
          }
        }

        // Method -> MyBatis / iBatis XML statement
        if (allRelevantXml.length > 0) {
          const xmlTargets: NavTarget[] = [];
          for (const xm of allRelevantXml) {
            for (const stmt of xm.data.statements) {
              if (stmt.id === method.name) {
                xmlTargets.push({
                  file: xm.file,
                  span: stmt.span,
                  label: `${path.basename(xm.file)} <${stmt.tag} id="${stmt.id}">`,
                  detail: xm.data.dialect === "ibatis" ? "iBatis XML" : "MyBatis XML",
                  category: "mybatis-xml",
                });
              }
            }
          }
          if (xmlTargets.length > 0) {
            const hasIbatis = xmlTargets.some((t) => t.detail.startsWith("iBatis"));
            addGroup(method.span, {
              kind: "mybatis-xml",
              title: hasIbatis ? "iBatis XML" : "MyBatis XML",
              shortLabel: "",
              targets: xmlTargets,
            });
          }
        }

        // Event Listener Method -> Event Publishers
        if (method.listenedEvents.length > 0) {
          const pubTargets: NavTarget[] = [];
          for (const ev of method.listenedEvents) {
            pubTargets.push(...findMatchingEventPublishers(graph, ev, data.wildcardImports));
          }
          if (pubTargets.length > 0) {
            addGroup(method.span, {
              kind: "event-sub",
              title: "事件发布位置",
              shortLabel: "",
              targets: pubTargets,
            });
          }
        }
      }
    }

    // 2. Event Publish Calls -> Event Listeners
    for (const pub of data.eventPublishes) {
      const listenerTargets = findMatchingEventListeners(graph, pub, data.wildcardImports);
      if (listenerTargets.length > 0) {
        addGroup(pub.span, {
          kind: "event-pub",
          title: `事件监听 (${pub.eventType.simpleName})`,
          shortLabel: "",
          targets: listenerTargets,
        });
      }
    }

    // 3. Java iBatis / MyBatis String-based SQL Calls -> XML Statements
    for (const call of data.sqlCalls) {
      const stmtTargets = findXmlStatementsForSqlCall(graph, call);
      if (stmtTargets.length > 0) {
        const isIbatis = stmtTargets.some((t) => t.detail.startsWith("iBatis"));
        addGroup(call.span, {
          kind: "mybatis-xml",
          title: isIbatis ? "iBatis XML" : "MyBatis XML",
          shortLabel: "",
          targets: stmtTargets,
        });
      }
    }

    // 4. XML Mapper / sqlMap -> Java Mapper / DAO / iBatis Call Sites
    if (data.xmlMapper) {
      const xm: IndexedXmlMapper = { file, data: data.xmlMapper };
      const matchedTypes = findMatchingJavaTypesForXml(graph, xm);

      // Namespace -> Java Mapper interface / DAO class
      if (matchedTypes.length > 0 && data.xmlMapper.namespace) {
        addGroup(data.xmlMapper.namespaceSimpleSpan, {
          kind: "mybatis-java",
          title: "Java Mapper",
          shortLabel: "",
          targets: matchedTypes.map((t) => ({
            file: t.file,
            span: t.decl.span,
            label: t.decl.qualifiedName,
            detail: t.decl.kind === "interface" ? "Mapper 接口" : "DAO 类",
            category: "mybatis-java",
          })),
        });
      }

      // Include ancestor interfaces of matched types (for inherited mapper methods)
      const allTypesWithAncestors: IndexedType[] = [...matchedTypes];
      for (const mt of matchedTypes) {
        for (const anc of collectAncestors(graph, mt)) {
          if (!allTypesWithAncestors.includes(anc)) allTypesWithAncestors.push(anc);
        }
      }

      // Statement id -> Java Mapper method(s) + Java iBatis/MyBatis call sites
      for (const stmt of data.xmlMapper.statements) {
        const javaTargets: NavTarget[] = [];

        for (const t of allTypesWithAncestors) {
          for (const m of t.decl.methods) {
            if (m.name === stmt.id) {
              javaTargets.push({
                file: t.file,
                span: m.span,
                label: `${t.decl.name}.${m.name}()`,
                detail: t.decl.kind === "interface" ? "Mapper 方法" : "DAO 方法",
                category: "mybatis-java",
              });
            }
          }
        }

        // Also link back to string-based iBatis / SqlSession calls
        if (data.xmlMapper.namespace) {
          const exactCalls = graph.sqlCallsByNsAndId.get(`${data.xmlMapper.namespace}#${stmt.id}`) || [];
          for (const c of exactCalls) {
            javaTargets.push({
              file: c.file,
              span: c.call.span,
              label: `${c.call.containerName}.${c.call.enclosingMethod}()`,
              detail: `SQL 调用 "${c.call.statementRef}"`,
              category: "mybatis-java",
            });
          }
          const simpleNs = simpleNameOf(data.xmlMapper.namespace);
          if (simpleNs !== data.xmlMapper.namespace) {
            const simpleCalls = graph.sqlCallsBySimpleNsAndId.get(`${simpleNs}#${stmt.id}`) || [];
            for (const c of simpleCalls) {
              javaTargets.push({
                file: c.file,
                span: c.call.span,
                label: `${c.call.containerName}.${c.call.enclosingMethod}()`,
                detail: `SQL 调用 "${c.call.statementRef}"`,
                category: "mybatis-java",
              });
            }
          }
        }
        const unqualifiedCalls = graph.sqlCallsUnqualifiedById.get(stmt.id) || [];
        if (unqualifiedCalls.length > 0) {
          const allWithId = graph.xmlStatementsById.get(stmt.id) || [];
          if (allWithId.length === 1 || data.xmlMapper.dialect === "ibatis") {
            for (const c of unqualifiedCalls) {
              javaTargets.push({
                file: c.file,
                span: c.call.span,
                label: `${c.call.containerName}.${c.call.enclosingMethod}()`,
                detail: `SQL 调用 "${c.call.statementRef}"`,
                category: "mybatis-java",
              });
            }
          }
        }

        if (javaTargets.length > 0) {
          addGroup(stmt.span, {
            kind: "mybatis-java",
            title: "Java Mapper / 调用",
            shortLabel: "",
            targets: javaTargets,
          });
        }
      }
    }

    // Build sorted final LineNavMarker[]
    const markers: LineNavMarker[] = [];
    for (const [line, bucket] of lineMap) {
      bucket.groups.sort((a, b) => ICON_PRIORITY[a.kind] - ICON_PRIORITY[b.kind]);
      markers.push({
        line,
        anchorSpan: bucket.anchorSpan,
        primaryKind: bucket.groups[0].kind,
        groups: bucket.groups,
      });
    }
    markers.sort((a, b) => a.line - b.line);
    return markers;
  }

  /**
   * Resolves Go-to-Definition targets at a specific position (for Cmd/Ctrl+Click / F12).
   * Handles MyBatis/iBatis XML namespace, statement id, <include refid>, resultMap, extends, parameterMap,
   * as well as Java iBatis string literal SQL calls.
   */
  resolveDefinitionAt(file: string, line: number, character: number): NavTarget[] {
    const entry = this.cache.get(file);
    if (!entry) return [];
    const graph = this.getRootGraph(entry.root);
    const data = entry.data;

    if (data.xmlMapper) {
      // 1. XML internal refs (<include refid>, resultMap, extends, parameterMap)
      for (const ref of data.xmlMapper.refs) {
        if (spanContains(ref.span, line, character)) {
          const key = `${ref.kind}#${ref.targetNamespace}#${ref.targetId}`;
          const hits = graph.xmlSymbolsByKey.get(key) || [];
          if (hits.length > 0) return dedupeTargets(hits, file, line);
        }
      }
      // 2. XML namespace or statement id -> Java Mapper / DAO / call sites
      const lineMarkers = this.resolveFileMarkers(file);
      const onLine = lineMarkers.find((m) => m.line === line);
      if (onLine) {
        const matchesNamespace =
          data.xmlMapper.namespace && spanContains(data.xmlMapper.namespaceFullSpan, line, character);
        const matchesStmt = data.xmlMapper.statements.some((s) => spanContains(s.span, line, character));
        if (matchesNamespace || matchesStmt) {
          return onLine.groups.flatMap((g) => g.targets);
        }
      }
      return [];
    }

    // Java iBatis/MyBatis string-based call: Cmd+Click on `"UserDAO.selectById"` jumps to XML!
    for (const call of data.sqlCalls) {
      if (spanContains(call.span, line, character)) {
        return dedupeTargets(findXmlStatementsForSqlCall(graph, call), file, line);
      }
    }

    return [];
  }

  /**
   * Resolves Go-to-Implementations targets (for Cmd+F12 / Ctrl+F12).
   * Returns only targets that native language servers (redhat.java, rust-analyzer, TypeScript LS)
   * do not know about: MyBatis/iBatis XML <-> Java and Event Publish <-> Listener, avoiding
   * duplicate Peek results alongside built-in LSP implementation providers.
   */
  resolveImplementationsAt(file: string, line: number, character: number): NavTarget[] {
    const markers = this.resolveFileMarkers(file);
    const onLine = markers.find((m) => m.line === line);
    if (!onLine) return [];
    if (
      character < onLine.anchorSpan.startCol - 1 ||
      character > onLine.anchorSpan.endCol + 1
    ) {
      return [];
    }
    return onLine.groups
      .filter(
        (g) =>
          g.kind === "mybatis-xml" ||
          g.kind === "mybatis-java" ||
          g.kind === "event-pub" ||
          g.kind === "event-sub",
      )
      .flatMap((g) => g.targets);
  }
}

function formatShortLabel(kind: NavIconKind, count: number, title: string): string {
  switch (kind) {
    case "implemented":
      return `${count} 个实现`;
    case "implementing":
      return count === 1 ? "↑ 接口" : `↑ ${count} 个接口`;
    case "overridden":
      return `${count} 个重写`;
    case "overriding":
      return count === 1 ? "↑ 父类" : `↑ ${count} 个父类`;
    case "mybatis-xml":
      return title.startsWith("iBatis")
        ? count === 1
          ? "→ iBatis XML"
          : `→ ${count} 个 iBatis XML`
        : count === 1
          ? "→ MyBatis XML"
          : `→ ${count} 个 MyBatis XML`;
    case "mybatis-java":
      return count === 1 ? "→ Mapper" : `→ ${count} 处 Java`;
    case "event-pub":
      return `${count} 个事件监听`;
    case "event-sub":
      return `${count} 处事件发布`;
  }
}
