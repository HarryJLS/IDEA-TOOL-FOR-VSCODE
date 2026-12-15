import test from "node:test";
import assert from "node:assert/strict";
import {
  buildFileReference,
  buildSymbolReference,
  cleanSymbolName,
  maskCodeLiterals,
  packageFromSourcePath,
  parseCSharpNamespace,
  parsePackageDeclaration,
  parsePhpNamespace,
  RefSymbol,
  RefSymbolKind,
  resolveChainFromText,
  resolveSymbolChain,
} from "../src/copyReference";

function makeRange(
  startLine: number,
  startCharacter: number,
  endLine: number,
  endCharacter: number,
) {
  return {
    start: { line: startLine, character: startCharacter },
    end: { line: endLine, character: endCharacter },
  };
}

function makeSymbol(
  name: string,
  kind: number,
  children: RefSymbol[] = [],
  range = makeRange(0, 0, 100, 0),
): RefSymbol {
  const selectionRange = {
    start: { line: range.start.line, character: range.start.character },
    end: { line: range.start.line, character: range.start.character + name.length },
  };
  return { name, kind, range, selectionRange, children };
}

function javaContext(overrides: Partial<Parameters<typeof buildSymbolReference>[1]> = {}) {
  return {
    languageId: "java",
    filePath:
      "/repo/service/src/main/java/com/zhongan/castle/zeus/ops/api/controller/ZenithRuleController.java",
    documentText:
      "package com.zhongan.castle.zeus.ops.api.controller;\n" +
      "public class ZenithRuleController {\n" +
      "    public void bindChatId() {}\n" +
      "}",
    workspaceRoot: "/repo",
    ...overrides,
  };
}

test("RefSymbolKind stays aligned with the 0-based vscode.SymbolKind enum", () => {
  assert.equal(RefSymbolKind.File, 0);
  assert.equal(RefSymbolKind.Package, 3);
  assert.equal(RefSymbolKind.Class, 4);
  assert.equal(RefSymbolKind.Method, 5);
  assert.equal(RefSymbolKind.Field, 7);
  assert.equal(RefSymbolKind.Constructor, 8);
  assert.equal(RefSymbolKind.Function, 11);
  assert.equal(RefSymbolKind.Variable, 12);
  assert.equal(RefSymbolKind.EnumMember, 21);
  assert.equal(RefSymbolKind.Struct, 22);
  assert.equal(RefSymbolKind.TypeParameter, 25);
});

test("builds the IDEA Java reference with package, nested types and #member", () => {
  const context = javaContext();
  const method = makeSymbol("bindChatId()", RefSymbolKind.Method);
  const controller = makeSymbol("ZenithRuleController", RefSymbolKind.Class, [
    method,
  ]);
  assert.equal(
    buildSymbolReference([controller, method], context),
    "com.zhongan.castle.zeus.ops.api.controller.ZenithRuleController#bindChatId",
  );

  const field = makeSymbol("timeoutSeconds", RefSymbolKind.Field);
  const nested = makeSymbol("Options", RefSymbolKind.Class, [field]);
  const outer = makeSymbol("ZenithRuleController", RefSymbolKind.Class, [nested]);
  assert.equal(
    buildSymbolReference([outer, nested, field], context),
    "com.zhongan.castle.zeus.ops.api.controller.ZenithRuleController.Options#timeoutSeconds",
  );

  const serviceField = makeSymbol("ctrlsysUserService", RefSymbolKind.Field);
  assert.equal(
    buildSymbolReference([controller, serviceField], context),
    "com.zhongan.castle.zeus.ops.api.controller.ZenithRuleController#ctrlsysUserService",
  );
});

test("keeps top-level Kotlin functions and local variables joined with dots", () => {
  const context = {
    languageId: "kotlin",
    filePath: "/repo/src/main/kotlin/com/acme/RuleService.kt",
    documentText: "package com.acme\n\nfun parseRule() {\n    val value = 1\n}",
    workspaceRoot: "/repo",
  };
  const local = makeSymbol("value", RefSymbolKind.Variable);
  const functionSymbol = makeSymbol("parseRule", RefSymbolKind.Function, [local]);
  assert.equal(
    buildSymbolReference([functionSymbol], context),
    "com.acme.parseRule",
  );
  assert.equal(
    buildSymbolReference([functionSymbol, local], context),
    "com.acme.parseRule.value",
  );
});

test("builds Python, Go, Rust, C#, PHP, Ruby and TypeScript references", () => {
  const python = buildSymbolReference(
    [
      makeSymbol("RuleService", RefSymbolKind.Class),
      makeSymbol("bind_chat_id", RefSymbolKind.Method),
    ],
    {
      languageId: "python",
      filePath: "/repo/src/com/zhongan/ops/services/rule.py",
      documentText: "",
      workspaceRoot: "/repo",
      pythonModule: "com.zhongan.ops.services.rule",
    },
  );
  assert.equal(python, "com.zhongan.ops.services.rule.RuleService.bind_chat_id");

  const go = buildSymbolReference(
    [
      makeSymbol("Server", RefSymbolKind.Struct),
      {
        ...makeSymbol("handle", RefSymbolKind.Method),
        detail: "func (s *Server) handle(ctx context.Context) error",
      },
    ],
    {
      languageId: "go",
      filePath: "/repo/pkg/server.go",
      documentText: "package pkg\n",
      workspaceRoot: "/repo",
      goModule: "github.com/acme/repo/pkg",
    },
  );
  assert.equal(go, "github.com/acme/repo/pkg.(*Server).handle");

  const genericGo = buildSymbolReference(
    [
      makeSymbol("Server", RefSymbolKind.Struct),
      {
        ...makeSymbol("handle", RefSymbolKind.Method),
        detail: "func (s *Server[T]) handle(ctx context.Context) error",
      },
    ],
    {
      languageId: "go",
      filePath: "/repo/pkg/server.go",
      documentText: "package pkg\n",
      workspaceRoot: "/repo",
      goModule: "github.com/acme/repo/pkg",
    },
  );
  assert.equal(genericGo, "github.com/acme/repo/pkg.(*Server[T]).handle");

  const flatGo = buildSymbolReference(
    [
      {
        ...makeSymbol("handle", RefSymbolKind.Method),
        detail: "func (s *Server) handle(ctx context.Context) error",
      },
    ],
    {
      languageId: "go",
      filePath: "/repo/pkg/server.go",
      documentText: "package pkg\n",
      workspaceRoot: "/repo",
      goModule: "github.com/acme/repo/pkg",
    },
  );
  assert.equal(flatGo, "github.com/acme/repo/pkg.(*Server).handle");

  const rust = buildSymbolReference(
    [
      makeSymbol("Server", RefSymbolKind.Struct),
      makeSymbol("handle", RefSymbolKind.Method),
    ],
    {
      languageId: "rust",
      filePath: "/repo/crates/api/src/http/server.rs",
      documentText: "",
      workspaceRoot: "/repo",
      cargoDir: "/repo/crates/api",
      cargoPackage: "api-server",
    },
  );
  assert.equal(rust, "crate::http::server::Server::handle");

  const rustBin = buildSymbolReference(
    [makeSymbol("main", RefSymbolKind.Function)],
    {
      languageId: "rust",
      filePath: "/repo/src/bin/tool.rs",
      documentText: "",
      workspaceRoot: "/repo",
      cargoDir: "/repo",
      cargoPackage: "tool",
    },
  );
  assert.equal(rustBin, "crate::main");

  const rustBinMain = buildSymbolReference(
    [makeSymbol("main", RefSymbolKind.Function)],
    {
      languageId: "rust",
      filePath: "/repo/src/bin/tool/main.rs",
      documentText: "",
      workspaceRoot: "/repo",
      cargoDir: "/repo",
      cargoPackage: "tool",
    },
  );
  assert.equal(rustBinMain, "crate::main");

  const rustBinModule = buildSymbolReference(
    [makeSymbol("helper", RefSymbolKind.Function)],
    {
      languageId: "rust",
      filePath: "/repo/src/bin/tool/helper.rs",
      documentText: "",
      workspaceRoot: "/repo",
      cargoDir: "/repo",
      cargoPackage: "tool",
    },
  );
  assert.equal(rustBinModule, "crate::helper::helper");

  const csharp = buildSymbolReference(
    [
      makeSymbol("UserController", RefSymbolKind.Class),
      makeSymbol("Index", RefSymbolKind.Method),
    ],
    {
      languageId: "csharp",
      filePath: "/repo/src/Controllers/UserController.cs",
      documentText: "namespace Zenith.Rule.Web;\n",
      workspaceRoot: "/repo",
    },
  );
  assert.equal(csharp, "Zenith.Rule.Web.UserController.Index");

  const php = buildSymbolReference(
    [
      makeSymbol("UserController", RefSymbolKind.Class),
      makeSymbol("index", RefSymbolKind.Method),
    ],
    {
      languageId: "php",
      filePath: "/repo/app/Http/Controllers/UserController.php",
      documentText: "<?php\nnamespace App\\Http\\Controllers;\n",
      workspaceRoot: "/repo",
    },
  );
  assert.equal(php, "App\\Http\\Controllers\\UserController::index");

  const ruby = buildSymbolReference(
    [
      makeSymbol("Foo", RefSymbolKind.Class),
      makeSymbol("Bar", RefSymbolKind.Class),
      makeSymbol("baz", RefSymbolKind.Method),
    ],
    {
      languageId: "ruby",
      filePath: "/repo/lib/foo/bar.rb",
      documentText: "",
      workspaceRoot: "/repo",
    },
  );
  assert.equal(ruby, "Foo::Bar#baz");

  const typescript = buildSymbolReference(
    [
      makeSymbol("AppComponent", RefSymbolKind.Class),
      makeSymbol("ngOnInit", RefSymbolKind.Method),
    ],
    {
      languageId: "typescript",
      filePath: "/repo/src/app/app.component.ts",
      documentText: "",
      workspaceRoot: "/repo",
    },
  );
  assert.equal(typescript, "src/app/app.component.ts#AppComponent.ngOnInit");

  // Language servers may expose Ruby modules, C# namespaces or Go package
  // clauses as container symbols; they must not be dropped or duplicated.
  const rubyModule = buildSymbolReference(
    [
      makeSymbol("Foo", RefSymbolKind.Module),
      makeSymbol("Bar", RefSymbolKind.Class),
      makeSymbol("baz", RefSymbolKind.Method),
    ],
    {
      languageId: "ruby",
      filePath: "/repo/lib/foo/bar.rb",
      documentText: "",
      workspaceRoot: "/repo",
    },
  );
  assert.equal(rubyModule, "Foo::Bar#baz");

  const csharpNamespace = buildSymbolReference(
    [
      makeSymbol("Zenith.Rule.Web", RefSymbolKind.Namespace),
      makeSymbol("UserController", RefSymbolKind.Class),
      makeSymbol("Index", RefSymbolKind.Method),
    ],
    {
      languageId: "csharp",
      filePath: "/repo/src/Controllers/UserController.cs",
      documentText: "namespace Zenith.Rule.Web;\n",
      workspaceRoot: "/repo",
    },
  );
  assert.equal(csharpNamespace, "Zenith.Rule.Web.UserController.Index");

  const phpNamespace = buildSymbolReference(
    [
      makeSymbol("App\\Http\\Controllers", RefSymbolKind.Namespace),
      makeSymbol("UserController", RefSymbolKind.Class),
      makeSymbol("index", RefSymbolKind.Method),
    ],
    {
      languageId: "php",
      filePath: "/repo/app/Http/Controllers/UserController.php",
      documentText: "<?php\nnamespace App\\Http\\Controllers;\n",
      workspaceRoot: "/repo",
    },
  );
  assert.equal(phpNamespace, "App\\Http\\Controllers\\UserController::index");

  const goPackageSymbol = buildSymbolReference(
    [
      makeSymbol("pkg", RefSymbolKind.Module),
      makeSymbol("Server", RefSymbolKind.Struct),
      makeSymbol("handle", RefSymbolKind.Method),
    ],
    {
      languageId: "go",
      filePath: "/repo/pkg/server.go",
      documentText: "package pkg\n",
      workspaceRoot: "/repo",
      goModule: "github.com/acme/repo/pkg",
    },
  );
  assert.equal(goPackageSymbol, "github.com/acme/repo/pkg.Server.handle");
});

test("resolves the deepest symbol chain at the caret", () => {
  const method = makeSymbol("handle", RefSymbolKind.Method, [], makeRange(20, 4, 40, 5));
  const controller = makeSymbol("ZenithRuleController", RefSymbolKind.Class, [method], makeRange(0, 0, 50, 1));
  const symbols = [controller];

  assert.deepEqual(
    resolveSymbolChain(symbols, { line: 35, character: 0 }).map((s) => s.name),
    ["ZenithRuleController", "handle"],
  );
  assert.deepEqual(
    resolveSymbolChain(symbols, { line: 20, character: 8 }).map((s) => s.name),
    ["ZenithRuleController", "handle"],
  );
  assert.deepEqual(
    resolveSymbolChain(symbols, { line: 5, character: 0 }).map((s) => s.name),
    ["ZenithRuleController"],
  );
});

test("falls back to file references when no symbol is resolved", () => {
  assert.equal(
    buildFileReference({
      languageId: "java",
      filePath: "/repo/module/src/main/java/com/acme/Foo.java",
      documentText: "",
      workspaceRoot: "/repo",
    }),
    "com.acme.Foo",
  );
  assert.equal(
    buildFileReference({
      languageId: "typescript",
      filePath: "/repo/src/view.tsx",
      documentText: "",
      workspaceRoot: "/repo",
    }),
    "src/view.tsx",
  );
  assert.equal(
    buildFileReference({
      languageId: "python",
      filePath: "/repo/src/pkg/mod.py",
      documentText: "",
      workspaceRoot: "/repo",
      pythonModule: "pkg.mod",
    }),
    "pkg.mod",
  );
  assert.equal(
    buildFileReference({
      languageId: "python",
      filePath: "/repo/src/pkg/types.pyi",
      documentText: "",
      workspaceRoot: "/repo",
    }),
    "pkg.types",
  );
  assert.equal(
    buildFileReference({
      languageId: "python",
      filePath: "/repo/src/pkg/__init__.pyi",
      documentText: "",
      workspaceRoot: "/repo",
    }),
    "pkg",
  );
});

test("parses package, namespace and symbol display names", () => {
  assert.equal(
    parsePackageDeclaration("package com.zhongan.castle;\n\nclass Foo {}"),
    "com.zhongan.castle",
  );
  assert.equal(
    packageFromSourcePath(
      "/repo/module/src/main/java/com/zhongan/castle/ZenithRuleController.java",
    ),
    "com.zhongan.castle",
  );
  assert.equal(
    parseCSharpNamespace("namespace Zenith.Rule.Web;\npublic class Foo {}"),
    "Zenith.Rule.Web",
  );
  assert.equal(
    parsePhpNamespace("namespace App\\Http\\Controllers;"),
    "App\\Http\\Controllers",
  );
  assert.equal(
    parsePhpNamespace("namespace App\\Http\\Controllers {"),
    "App\\Http\\Controllers",
  );
  assert.equal(cleanSymbolName("bindChatId()"), "bindChatId");
  assert.equal(cleanSymbolName("Map<String, List<Integer>>"), "Map");
  assert.equal(cleanSymbolName("impl Display for Server"), "Server");
  assert.equal(cleanSymbolName("get value"), "value");
});

test("masks comments and literals before scanning braces", () => {
  const masked = maskCodeLiterals(
    'class A { void m() { String s = "}{"; /* } */ // {\n } }',
  );
  assert.equal(masked.includes('"}{"'), false);
  assert.equal(masked.length, 'class A { void m() { String s = "}{"; /* } */ // {\n } }'.length);
});

test("falls back to a Java brace scan without a language server", () => {
  const text = `package com.acme;

public class Outer {
  private String name;

  @GetMapping("/x")
  public void handle() {
    Runnable r = () -> { };
    if (name != null) {
      // cursor
    }
  }

  class Inner {
    void go() {
      // inner cursor
    }
  }
}`;
  const cursor = text.indexOf("// cursor");
  const innerCursor = text.indexOf("// inner cursor");
  assert.deepEqual(
    resolveChainFromText(text, cursor, "java").map((s) => s.name),
    ["Outer", "handle"],
  );
  assert.deepEqual(
    resolveChainFromText(text, innerCursor, "java").map((s) => s.name),
    ["Outer", "Inner", "go"],
  );
});

test("resolves backtick Kotlin function names in the fallback scan", () => {
  const text = `package com.acme
class Service {
    fun \`load rules\`() {
        // cursor
    }
}`;
  const cursor = text.indexOf("// cursor");
  assert.deepEqual(
    resolveChainFromText(text, cursor, "kotlin").map((s) => s.name),
    ["Service", "load rules"],
  );
});

test("fallback recognizes declarations whose block is ahead of the caret", () => {
  const text = `package com.acme;

public class ZenithRuleController {
    private final UserService ctrlsysUserService;

    public void bindChatId() {
        String localValue = "";
    }
}`;
  const methodOffset = text.indexOf("bindChatId");
  assert.deepEqual(
    resolveChainFromText(text, methodOffset, "java").map((s) => s.name),
    ["ZenithRuleController", "bindChatId"],
  );

  const fieldOffset = text.indexOf("ctrlsysUserService");
  const fieldChain = resolveChainFromText(text, fieldOffset, "java");
  assert.deepEqual(
    fieldChain.map((s) => s.name),
    ["ZenithRuleController", "ctrlsysUserService"],
  );
  assert.equal(
    buildSymbolReference(fieldChain, {
      languageId: "java",
      filePath: "/repo/src/main/java/com/acme/ZenithRuleController.java",
      documentText: text,
      workspaceRoot: "/repo",
    }),
    "com.acme.ZenithRuleController#ctrlsysUserService",
  );

  const localOffset = text.indexOf("localValue");
  assert.deepEqual(
    resolveChainFromText(text, localOffset, "java").map((s) => s.name),
    ["ZenithRuleController", "bindChatId", "localValue"],
  );
});

test("fallback does not treat comparisons or plain reads as declarations", () => {
  const text = `class Outer {
  void m() {
    if (x == y) { }
    this.ctrlsysUserService;
  }
}`;
  const comparison = text.indexOf("x ==");
  assert.deepEqual(
    resolveChainFromText(text, comparison, "java").map((s) => s.name),
    ["Outer", "m"],
  );

  const fieldAccess = text.indexOf("ctrlsysUserService");
  const chain = resolveChainFromText(text, fieldAccess, "java");
  assert.deepEqual(
    chain.map((s) => s.name),
    ["Outer", "ctrlsysUserService"],
  );
  assert.equal(
    buildSymbolReference(chain, {
      languageId: "java",
      filePath: "/repo/src/main/java/com/acme/Outer.java",
      documentText: text,
      workspaceRoot: "/repo",
    }),
    "com.acme.Outer#ctrlsysUserService",
  );
});

test("fallback separates Kotlin properties and expression-body methods from later declarations", () => {
  const text = `package com.acme
class Service {
    val name: String = "x"

    fun compute(): Int = 1

    fun execute() {
        // cursor
    }
}`;
  const propertyOffset = text.indexOf("name");
  assert.deepEqual(
    resolveChainFromText(text, propertyOffset, "kotlin").map((s) => s.name),
    ["Service", "name"],
  );

  const computeOffset = text.indexOf("compute");
  assert.deepEqual(
    resolveChainFromText(text, computeOffset, "kotlin").map((s) => s.name),
    ["Service", "compute"],
  );
});

test("fallback recognizes blockless Java interface methods but not calls", () => {
  const interfaceText = `interface Service {
    void run();
    void execute();
}`;
  const runOffset = interfaceText.indexOf("run");
  assert.deepEqual(
    resolveChainFromText(interfaceText, runOffset, "java").map((s) => s.name),
    ["Service", "run"],
  );

  const callText = `class Service {
  void caller() {
    this.run();
  }
}`;
  const callOffset = callText.indexOf("run");
  assert.deepEqual(
    resolveChainFromText(callText, callOffset, "java").map((s) => s.name),
    ["Service", "caller"],
  );
});

test("fallback does not attach a later local class to a comment before it", () => {
  const text = `class Outer {
  void m() {
    // cursor
    class Local { }
  }
}`;
  const cursor = text.indexOf("// cursor");
  assert.deepEqual(
    resolveChainFromText(text, cursor, "java").map((s) => s.name),
    ["Outer", "m"],
  );
});

test("fallback resolves a class declaration name", () => {
  const text = `package com.acme;

public class Outer {
}`;
  const offset = text.indexOf("Outer");
  const chain = resolveChainFromText(text, offset, "java");
  assert.deepEqual(
    chain.map((s) => s.name),
    ["Outer"],
  );
  assert.equal(
    buildSymbolReference(chain, {
      languageId: "java",
      filePath: "/repo/src/main/java/com/acme/Outer.java",
      documentText: text,
      workspaceRoot: "/repo",
    }),
    "com.acme.Outer",
  );
});

test("falls back to a Kotlin brace scan for functions and classes", () => {
  const text = `package com.acme

class Service {
    fun execute() {
        val result = listOf(1).map { it + 1 }
        // cursor
    }
}`;
  const cursor = text.indexOf("// cursor");
  assert.deepEqual(
    resolveChainFromText(text, cursor, "kotlin").map((s) => s.name),
    ["Service", "execute"],
  );
});

test("ignores braces inside strings and comments during the fallback scan", () => {
  const text = `class A {
  void m() {
    String braces = "}{";
    /* } { */
    // cursor
  }
}`;
  const cursor = text.indexOf("// cursor");
  assert.deepEqual(
    resolveChainFromText(text, cursor, "java").map((s) => s.name),
    ["A", "m"],
  );
});
