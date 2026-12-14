import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import ts from "typescript";
import { ConfigStore } from "../src/store";
import { makeConfig, RunConfig } from "../src/model";
import * as toolchains from "../src/toolchains";
import * as javaSdk from "../src/javaSdk";
import * as ideaSdk from "../src/ideaSdk";

const require = createRequire(import.meta.url);

test("configuration editor saves distinct copies, saves before switching, and reruns edited settings", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "starttool-panel-"));
  try {
    const store = new ConfigStore([root]);
    await store.initialize();
    const entry = makeConfig(root, "go", ".", "Server");
    const original = await store.save(entry);
    let receive: (message: any) => Promise<void> = async () => {};
    const messages: any[] = [];
    let globalPaths: toolchains.ToolchainPaths = { java: ["/saved/jdk"], node: [] };
    const updates: any[] = [];
    const scans: toolchains.ToolchainPaths[] = [];
    const webview = {
      html: "",
      asWebviewUri: (uri: string) => uri,
      postMessage: (message: any) => { messages.push(message); return Promise.resolve(true); },
      onDidReceiveMessage: (callback: typeof receive) => { receive = callback; },
    };
    const vscode = {
      Uri: { joinPath: (...parts: string[]) => parts.join("/") },
      ViewColumn: { Active: 1 },
      ConfigurationTarget: { Global: 1 },
      workspace: { getConfiguration: () => ({
        inspect: () => ({ globalValue: globalPaths, workspaceValue: { node: ["/ignored/workspace/node"] } }),
        update: async (key: string, value: any, target: any) => { updates.push({ key, value, target }); globalPaths = value; },
      }) },
      window: { createWebviewPanel: () => ({ webview, onDidDispose() {}, reveal() {}, dispose() {} }) },
    };
    const code = ts.transpileModule(await fs.readFile(path.resolve("src/configPanel.ts"), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText;
    const exports: any = {};
    vm.runInNewContext(code, { exports, require: (name: string) => name === "vscode" ? vscode : name === "./toolchains" ? {
      ...toolchains,
      scanToolchains: async (saved: toolchains.ToolchainPaths) => { scans.push(saved); return []; },
    } : name === "./javaSdk" ? {
      ...javaSdk,
      discoverIdeaJavaToolchains: async () => [],
    } : name === "./ideaSdk" ? {
      ...ideaSdk,
      readAllIdeaRegisteredSdks: async () => ({ sdks: [], candidates: [] }),
    } : require(name) });
    const reruns: RunConfig[] = [];
    const runs: Array<{ config: RunConfig; debug: boolean }> = [];
    const stops: Array<RunConfig | undefined> = [];
    const panel = new exports.ConfigPanel(
      { extensionUri: "extension", subscriptions: [] }, store,
      { runningIds: () => [], runningCount: () => 0, running: () => true },
      async (config: RunConfig, debug: boolean) => { runs.push({ config, debug }); },
      async (config: RunConfig) => { reruns.push(config); },
      async (config?: RunConfig) => { stops.push(config); }, async () => {}, () => {},
    );
    panel.open();
    await receive({ type: "ready" });
    await new Promise(done => setImmediate(done));
    assert.match(webview.html, /id="toolchainPath"/);
    assert.equal(scans.length, 1);
    assert.deepEqual(scans[0].node, []);
    panel.open();
    await new Promise(done => setImmediate(done));
    assert.equal(scans.length, 2);
    await receive({ type: "addToolchain", kind: "npm", path: process.execPath });
    assert.equal(updates[0].key, "toolchainPaths");
    assert.equal(updates[0].target, vscode.ConfigurationTarget.Global);
    assert.deepEqual(globalPaths.java, ["/saved/jdk"]);
    assert.equal(globalPaths.node?.length, 1);
    assert.equal(messages.at(-1).type, "toolchainAdded");
    await receive({ type: "addToolchain", kind: "node", path: "/missing/starttool/node" });
    assert.equal(updates.length, 1);
    assert.equal(messages.at(-1).type, "error");
    assert.match(webview.html, /id="envRows"/);
    assert.match(webview.html, /id="args"/);
    assert.match(webview.html, /id="footerStop"/);
    assert.doesNotMatch(webview.html, /id="topStop"[^>]*hidden/);
    await receive({ type: "stop" });
    assert.equal(stops[0]?.id, original.id);
    await receive({ type: "save", config: { ...original, id: "", source: undefined, name: "Test environment", env: { LOG_LEVEL: "debug" }, args: "--port 8081" } });
    assert.equal(store.configs.length, 2);
    const variant = store.current()!;
    assert.notEqual(variant.id, original.id);
    await receive({ type: "select", id: original.id, originalId: variant.id, config: { ...variant, args: "--port 8082" } });
    assert.equal(store.current()?.id, original.id);
    assert.equal(store.configs.find((c) => c.id === variant.id)?.args, "--port 8082");
    await receive({ type: "rerun", originalId: original.id, config: { ...original, args: "--port 8083", env: { LOG_LEVEL: "info" } } });
    assert.equal(reruns[0].args, "--port 8083");
    assert.deepEqual(reruns[0].env, { LOG_LEVEL: "info" });
    await receive({ type: "debug", originalId: original.id, config: { ...store.current()!, vmArgs: "-race", toolchainPath: "/go/bin/go" } });
    assert.equal(runs[0].debug, true);
    assert.equal(runs[0].config.vmArgs, "-race");
    assert.equal(runs[0].config.toolchainPath, "/go/bin/go");
    await receive({ type: "save", originalId: original.id, config: { ...store.current()!, args: '"unclosed' } });
    assert.equal(messages.at(-1).type, "error");
    assert.equal(store.current()?.args, "--port 8083");
    await store.reload();
    assert.equal(store.configs.find(c => c.id === original.id)?.toolchainPath, "/go/bin/go");
    assert.equal(store.configs.length, 2);
    assert.equal(store.configs.find((c) => c.id === variant.id)?.args, "--port 8082");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
