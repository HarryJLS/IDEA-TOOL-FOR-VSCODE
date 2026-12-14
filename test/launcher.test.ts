import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import ts from "typescript";
import { makeConfig } from "../src/model";

const require = createRequire(path.resolve("src/launcher.ts"));
const root = path.resolve("/tmp/starttool-launcher-fixture");
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { resolve, promise };
};
async function harness() {
  let endTask: (event: any) => void = () => {};
  let startSession: (session: any) => void = () => {};
  let endSession: (session: any) => void = () => {};
  const pendingTasks: Array<ReturnType<typeof deferred<any>>> = [];
  const pendingDebug: Array<{ plan: any; result: ReturnType<typeof deferred<boolean>> }> = [];
  const terminated: any[] = [];
  const subscriptions = { dispose() {} };
  const vscode = {
    workspace: { isTrusted: true, workspaceFolders: [{ uri: { fsPath: root } }], getConfiguration: () => ({ get: (_: string, fallback: any) => fallback }) },
    window: { showInformationMessage() {}, showErrorMessage() {} },
    extensions: { all: [{ packageJSON: { contributes: { debuggers: [{ type: "pwa-node" }] } } }] },
    commands: { executeCommand: async () => {} },
    Task: class { presentationOptions: any; constructor(..._args: any[]) {} },
    ShellExecution: class { constructor(..._args: any[]) {} },
    TaskRevealKind: { Always: 1 }, TaskPanelKind: { New: 1, Dedicated: 2 },
    tasks: {
      onDidEndTask: (callback: typeof endTask) => { endTask = callback; return subscriptions; },
      executeTask: async () => { const pending = deferred<any>(); pendingTasks.push(pending); return pending.promise; },
    },
    debug: {
      onDidStartDebugSession: (callback: typeof startSession) => { startSession = callback; return subscriptions; },
      onDidTerminateDebugSession: (callback: typeof endSession) => { endSession = callback; return subscriptions; },
      startDebugging: async (_folder: any, plan: any) => { const result = deferred<boolean>(); pendingDebug.push({ plan, result }); return result.promise; },
      stopDebugging: async (session: any) => { terminated.push(session); endSession(session); },
    },
  };
  const code = ts.transpileModule(await fs.readFile(path.resolve("src/launcher.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const exports: any = {};
  vm.runInNewContext(code, { exports, setTimeout, require: (name: string) => name === "vscode" ? vscode : require(name) });
  const launcher = new exports.Launcher(() => {});
  const execution = () => {
    const exec = { terminate: () => { terminated.push(exec); endTask({ execution: exec }); } };
    return exec;
  };
  return { launcher, pendingTasks, pendingDebug, terminated, execution, startSession };
}
async function flush() { await new Promise((done) => setImmediate(done)); }

test("stop during task startup cancels and terminates the late process", async () => {
  const h = await harness();
  const config = makeConfig(root, "node", "server.js", "Server");
  const launch = h.launcher.launch(config, false);
  await flush();
  assert.equal(h.launcher.runningCount(), 1);
  await h.launcher.stop(config);
  const execution = h.execution();
  h.pendingTasks[0].resolve(execution);
  await launch;
  assert.equal(h.terminated[0], execution);
  assert.equal(h.launcher.running(config.id), false);
  assert.equal(h.launcher.runningCount(), 0);
});

test("stop terminates every parallel instance of the selected configuration only", async () => {
  const h = await harness();
  const config = makeConfig(root, "node", "server.js", "Parallel", { allowParallel: true });
  const other = makeConfig(root, "node", "other.js", "Other");
  const launches = [h.launcher.launch(config, false), h.launcher.launch(config, false), h.launcher.launch(other, false)];
  await flush();
  assert.equal(h.launcher.runningCount(), 3);
  const executions = [h.execution(), h.execution(), h.execution()];
  h.pendingTasks.forEach((pending, i) => pending.resolve(executions[i]));
  await Promise.all(launches);
  await h.launcher.stop(config);
  assert.equal(h.terminated.length, 2);
  assert.equal(h.launcher.running(config.id), false);
  assert.equal(h.launcher.running(other.id), true);
  await h.launcher.stop();
  assert.equal(h.terminated.length, 3);
  assert.equal(h.launcher.runningCount(), 0);
});

test("a pending parallel launch remains tracked when another launch finishes", async () => {
  const h = await harness();
  const config = makeConfig(root, "node", "server.js", "Parallel", { allowParallel: true });
  const first = h.launcher.launch(config, false);
  const second = h.launcher.launch(config, false);
  await flush();
  const a = h.execution();
  h.pendingTasks[0].resolve(a);
  await first;
  a.terminate();
  assert.equal(h.launcher.running(config.id), true);
  assert.equal(h.launcher.runningCount(), 1);
  await h.launcher.stop();
  const b = h.execution();
  h.pendingTasks[1].resolve(b);
  await second;
  assert.equal(h.terminated[1], b);
  assert.equal(h.launcher.runningCount(), 0);
});

test("stop during debugger startup terminates the late session", async () => {
  const h = await harness();
  const config = makeConfig(root, "node", "server.js", "Debug server");
  const launch = h.launcher.launch(config, true);
  await flush();
  await h.launcher.stop(config);
  const session = { id: "late-session", configuration: h.pendingDebug[0].plan };
  h.startSession(session);
  h.pendingDebug[0].result.resolve(true);
  await launch;
  assert.equal(h.terminated[0], session);
  assert.equal(h.launcher.runningCount(), 0);
  assert.equal(h.launcher.running(config.id), false);
});
