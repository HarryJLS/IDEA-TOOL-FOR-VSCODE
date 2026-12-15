const test = require("node:test");
const assert = require("node:assert/strict");
const { loadSource } = require("./helpers.cjs");

function pos(line, character) {
  return { line, character };
}

function range(startLine, startChar, endLine, endChar) {
  return { start: pos(startLine, startChar), end: pos(endLine, endChar) };
}

function makeDocument(uri, languageId, text, symbols) {
  const lines = text.split("\n");
  return {
    uri: { toString: () => uri, fsPath: uri, scheme: "file" },
    languageId,
    getText: () => text,
    offsetAt: (position) => {
      let offset = 0;
      for (let i = 0; i < position.line && i < lines.length; i++) {
        offset += lines[i].length + 1;
      }
      return offset + position.character;
    },
    getWordRangeAtPosition: (position) => {
      const line = lines[position.line] || "";
      const start = Math.min(position.character, line.length);
      let from = start;
      while (from > 0 && /\w/.test(line[from - 1])) from--;
      let to = start;
      while (to < line.length && /\w/.test(line[to])) to++;
      return from < to ? range(position.line, from, position.line, to) : undefined;
    },
    symbols,
  };
}

function makeVscode(source, target) {
  let copied = "";
  return {
    copied: () => copied,
    window: {
      activeTextEditor: undefined,
      showInformationMessage: () => undefined,
      showErrorMessage: () => undefined,
    },
    workspace: {
      textDocuments: [source, target],
      openTextDocument: async () => target,
      getWorkspaceFolder: () => ({ uri: { fsPath: "/repo" } }),
    },
    env: {
      clipboard: {
        writeText: async (text) => {
          copied = text;
        },
      },
    },
    commands: {
      executeCommand: async (command, uri) => {
        if (command === "vscode.executeDocumentSymbolProvider") {
          if (uri.toString() === target.uri.toString()) return target.symbols;
          return source.symbols;
        }
        if (command === "vscode.executeDefinitionProvider") {
          return source.definitionResult;
        }
        return undefined;
      },
    },
  };
}

function sourceSymbols() {
  return [
    {
      name: "Caller",
      detail: "",
      kind: 4,
      range: range(1, 0, 1, 40),
      selectionRange: range(1, 6, 1, 12),
      children: [
        {
          name: "run()",
          detail: "",
          kind: 5,
          range: range(1, 15, 1, 38),
          selectionRange: range(1, 21, 1, 24),
          children: [],
        },
      ],
    },
  ];
}

function targetSymbols() {
  return [
    {
      name: "Target",
      detail: "",
      kind: 4,
      range: range(1, 0, 1, 32),
      selectionRange: range(1, 6, 1, 12),
      children: [
        {
          name: "call()",
          detail: "",
          kind: 5,
          range: range(1, 15, 1, 30),
          selectionRange: range(1, 21, 1, 25),
          children: [],
        },
      ],
    },
  ];
}

test("copyReferenceAt follows a definition and builds the target symbol reference", async () => {
  const source = makeDocument(
    "/repo/src/Caller.java",
    "java",
    "package com.acme;\nclass Caller { void run() { target.call(); } }",
    sourceSymbols(),
  );
  source.definitionResult = [
    {
      targetUri: { toString: () => "/repo/src/Target.java", fsPath: "/repo/src/Target.java", scheme: "file" },
      targetRange: range(1, 15, 1, 30),
      targetSelectionRange: range(1, 21, 1, 25),
    },
  ];
  const target = makeDocument(
    "/repo/src/Target.java",
    "java",
    "package com.acme;\nclass Target { void call() {} }",
    targetSymbols(),
  );
  const vscode = makeVscode(source, target);
  const { copyReferenceAt } = loadSource("src/copyReferenceCommand.ts", vscode);

  const reference = await copyReferenceAt({
    document: source,
    selection: { isEmpty: true, active: pos(1, 38), start: pos(1, 38) },
  });

  assert.equal(reference, "com.acme.Target#call");
  assert.equal(vscode.copied(), "com.acme.Target#call");
});

test("copyReferenceAt rebuilds containers from flat SymbolInformation results", async () => {
  const source = makeDocument(
    "/repo/src/Caller.java",
    "java",
    "package com.acme;\nclass Caller { void run() { target.call(); } }",
    sourceSymbols(),
  );
  source.definitionResult = [
    {
      targetUri: { toString: () => "/repo/src/Target.java", fsPath: "/repo/src/Target.java", scheme: "file" },
      targetRange: range(1, 21, 1, 25),
      targetSelectionRange: range(1, 21, 1, 25),
    },
  ];
  const target = makeDocument(
    "/repo/src/Target.java",
    "java",
    "package com.acme;\nclass Target { void call() {} }",
    [
      {
        name: "call()",
        kind: 5,
        location: { range: range(1, 21, 1, 25) },
        containerName: "com.acme.Target",
      },
    ],
  );
  const vscode = makeVscode(source, target);
  const { copyReferenceAt } = loadSource("src/copyReferenceCommand.ts", vscode);

  const reference = await copyReferenceAt({
    document: source,
    selection: { isEmpty: true, active: pos(1, 38), start: pos(1, 38) },
  });

  assert.equal(reference, "com.acme.Target#call");
});

test("copyReferenceAt uses enclosing symbols when no definition is available", async () => {
  const source = makeDocument(
    "/repo/src/Caller.java",
    "java",
    "package com.acme;\nclass Caller { void run() { target.call(); } }",
    sourceSymbols(),
  );
  source.definitionResult = [];
  const target = makeDocument("/repo/src/Target.java", "java", "", []);
  const vscode = makeVscode(source, target);
  const { copyReferenceAt } = loadSource("src/copyReferenceCommand.ts", vscode);

  const reference = await copyReferenceAt({
    document: source,
    selection: { isEmpty: true, active: pos(1, 22), start: pos(1, 22) },
  });

  assert.equal(reference, "com.acme.Caller#run");
});
