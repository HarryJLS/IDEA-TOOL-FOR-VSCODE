import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { XMLBuilder, XMLParser } from "fast-xml-parser";
import { readIdea, readOwnFields, writeIdea } from "../src/idea";
import { runPlan, debugPlan } from "../src/launchPlan";
import { makeConfig } from "../src/model";
import { resolveRuntimeToolchain } from "../src/ideaSdk";

const root = path.join(os.tmpdir(), "starttool-sdk-compatibility");
const source = path.join(root, ".idea", "runConfigurations", "sdk.xml");
const wrap = (body: string) => `<component name="ProjectRunConfigurationManager">${body}</component>`;
const load = (xml: string) => readOwnFields(xml, readIdea(xml, root, source))[0];
const parser = new XMLParser({ ignoreAttributes: false, parseAttributeValue: false });
const builder = new XMLBuilder({ ignoreAttributes: false, suppressBooleanAttributes: false });
function editNative(xml: string, edit: (node: any) => void): string {
  const doc = parser.parse(xml);
  edit(doc.component.configuration);
  return builder.build(doc);
}

test("Node and TypeScript use IDEA path-to-node and migrate the old plugin attribute", () => {
  for (const entry of ["server.js", "server.ts"]) {
    const old = path.join(root, "node22", "bin", "node");
    const selected = path.join(root, "node24", "bin", "node");
    const xml = wrap(`<configuration name="Node" type="NodeJSConfigurationType" path-to-js-file="${entry}" path-to-node="${old}" node-interpreter="/obsolete/node"/>`);
    assert.equal(load(xml).toolchainPath, old);
    const updated = writeIdea({ ...load(xml), toolchainPath: selected }, xml);
    const native = parser.parse(updated).component.configuration;
    assert.equal(native["@_path-to-node"], "$PROJECT_DIR$/node24/bin/node");
    assert.equal(native["@_node-interpreter"], undefined);
    assert.equal(load(updated).toolchainPath, selected);
    assert.equal(debugPlan(load(updated)).runtimeExecutable, entry.endsWith(".js") ? selected : (process.platform === "win32" ? "npx.cmd" : "npx"));
    const legacy = wrap(`<configuration name="Old" type="NodeJSConfigurationType" node-interpreter="${old}"/>`);
    assert.equal(load(legacy).toolchainPath, old);
    assert.equal(parser.parse(writeIdea(load(legacy), legacy)).component.configuration["@_path-to-node"], "$PROJECT_DIR$/node22/bin/node");
  }
});

test("IDEA Node and npm defaults override stale plugin SDK metadata", () => {
  for (const kind of ["node", "typescript", "npm"] as const) {
    const c = makeConfig(root, kind, kind === "npm" ? "dev" : `server.${kind === "typescript" ? "ts" : "js"}`, "App", {
      toolchainPath: path.join(root, "node24", "bin", "node"), interpreter: "/obsolete/node",
    });
    const saved = writeIdea(c);
    const edited = editNative(saved, node => {
      if (kind === "npm") node["node-interpreter"]["@_value"] = "project";
      else node["@_path-to-node"] = "project";
    });
    const restored = load(edited);
    assert.equal(restored.toolchainPath, undefined);
    assert.equal(restored.interpreter, undefined);
    assert.equal((debugPlan(restored).env as any).PATH, undefined);
    const reset = writeIdea({ ...load(saved), toolchainPath: undefined, interpreter: undefined }, saved);
    assert.equal(load(reset).toolchainPath, undefined);
  }
});

test("Python and Django respect module SDK and save an explicit interpreter consistently", () => {
  for (const type of ["PythonConfigurationType", "Python.DjangoServer"]) {
    const xml = wrap(`<configuration name="Python" type="${type}"><module name="app"/><option name="SCRIPT_NAME" value="app.py"/><option name="SDK_HOME" value="/old/python"/><option name="SDK_NAME" value="Old SDK"/><option name="INTERPRETER" value="old interpreter"/><option name="IS_MODULE_SDK" value="true"/></configuration>`);
    assert.equal(load(xml).toolchainPath, undefined);
    assert.equal(load(xml).interpreter, undefined);
    const selected = path.join(root, ".venv", "bin", "python");
    const saved = writeIdea({ ...load(xml), toolchainPath: selected }, xml);
    const fields = Object.fromEntries(parser.parse(saved).component.configuration.option.map((o: any) => [o["@_name"], o["@_value"]]));
    assert.equal(fields.IS_MODULE_SDK, "false");
    assert.equal(fields.SDK_HOME, "$PROJECT_DIR$/.venv/bin/python");
    assert.equal(fields.SDK_NAME, "");
    assert.equal(fields.INTERPRETER, "");
    assert.equal(runPlan(load(saved)).executable, selected);
    assert.equal(debugPlan(load(saved)).python, selected);

    // IDEA keeps SDK_HOME around when toggling the module switch.
    const edited = editNative(saved, node => {
      node.option.find((o: any) => o["@_name"] === "IS_MODULE_SDK")["@_value"] = "true";
    });
    assert.equal(load(edited).interpreter, undefined);
    assert.equal(load(edited).toolchainPath, undefined);
    assert.equal(debugPlan(load(edited)).python, undefined);
    const reset = writeIdea({ ...load(saved), toolchainPath: undefined, interpreter: undefined }, saved);
    assert.equal(load(reset).toolchainPath, undefined);
    assert.equal(parser.parse(reset).component.configuration.option.find((o: any) => o["@_name"] === "IS_MODULE_SDK")["@_value"], "true");
  }
});

test("Rust channel changes and native DEFAULT do not revive plugin metadata", () => {
  const xml = wrap('<configuration name="Rust" type="CargoCommandRunConfiguration"><option name="command" value="run"/><option name="channel" value="NIGHTLY"/></configuration>');
  const saved = writeIdea({ ...load(xml), rustChannel: "STABLE" }, xml);
  assert.equal(load(saved).rustChannel, "STABLE");
  const edited = editNative(saved, node => {
    node.option.find((o: any) => o["@_name"] === "channel")["@_value"] = "DEFAULT";
  });
  assert.equal(load(edited).rustChannel, undefined);
  const reset = writeIdea({ ...load(saved), rustChannel: undefined }, saved);
  assert.equal(load(reset).rustChannel, undefined);
});

test("Python module SDK inheritance resolves the module interpreter instead of stale SDK_HOME", { skip: process.platform === "win32" }, async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "starttool-python-module-"));
  try {
    const project = path.join(home, "app");
    const python = path.join(project, ".venv", "bin", "python");
    const registryRoot = path.join(home, "JetBrains");
    const optionsDir = path.join(registryRoot, "PyCharm2026.3", "options");
    await fs.mkdir(path.dirname(python), { recursive: true });
    await fs.mkdir(path.join(project, ".idea"));
    await fs.mkdir(optionsDir, { recursive: true });
    await fs.writeFile(python, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await fs.writeFile(path.join(project, "api.iml"), '<module><component name="NewModuleRootManager"><orderEntry type="jdk" jdkName="Module Python" jdkType="Python SDK"/></component></module>');
    await fs.writeFile(path.join(optionsDir, "jdk.table.xml"), `<application><component name="ProjectJdkTable"><jdk><name value="Module Python"/><type value="Python SDK"/><homePath value="${python}"/></jdk></component></application>`);
    const c = makeConfig(project, "python", "app.py", "Python", { module: "api", toolchainPath: "/obsolete/python", interpreter: "/obsolete/python" });
    const edited = editNative(writeIdea(c), node => {
      node.option.find((o: any) => o["@_name"] === "IS_MODULE_SDK")["@_value"] = "true";
    });
    const imported = readOwnFields(edited, readIdea(edited, project, "py.xml"))[0];
    const resolved = await resolveRuntimeToolchain(imported, { home, configRoots: [registryRoot] });
    assert.equal(runPlan(resolved).executable, python);
    assert.equal(debugPlan(resolved).python, python);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("Rust +toolchain run and debug preserve build flags and separate program arguments", () => {
  const c = makeConfig(root, "rust", "src/main.rs", "Rust", {
    command: '+nightly run --release --features "api tls" --bin server -- --port 8080', args: '--name "hello world"', bin: "server",
  });
  const run = runPlan(c);
  assert.deepEqual(run.args, ["+nightly", "run", "--release", "--features", "api tls", "--bin", "server", "--", "--port", "8080", "--name", "hello world"]);
  const debug = debugPlan(c);
  assert.deepEqual((debug.cargo as any).args, ["+nightly", "build", "--release", "--features", "api tls", "--bin", "server"]);
  assert.deepEqual(debug.args, ["--port", "8080", "--name", "hello world"]);
  const cargo = path.join(root, ".rustup", "toolchains", "stable-test", "bin", "cargo");
  const explicit = { ...c, toolchainPath: cargo };
  assert.equal(runPlan(explicit).executable, cargo);
  assert.equal(runPlan(explicit).args[0], "run");
  assert.equal((debugPlan(explicit).cargo as any).args[0], "build");
  assert.equal((debugPlan(explicit).cargo as any).env.RUSTUP_TOOLCHAIN, "stable-test");
  for (const command of ["+nightly", "+ run", "+nightly test"]) {
    assert.throws(() => runPlan({ ...c, command }), /cargo run/);
    assert.throws(() => debugPlan({ ...c, command }), /cargo run/);
  }
});

test("Rust command override resolves the installed toolchain for run and debug", { skip: process.platform === "win32" }, async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "starttool-rust-prefix-"));
  try {
    const project = path.join(home, "app");
    await fs.mkdir(project);
    const tcRoot = path.join(home, ".rustup", "toolchains");
    for (const name of ["nightly-test", "stable-test"]) {
      await fs.mkdir(path.join(tcRoot, name, "bin"), { recursive: true });
      for (const exe of ["cargo", "rustc"]) await fs.writeFile(path.join(tcRoot, name, "bin", exe), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }
    const c = makeConfig(project, "rust", "src/main.rs", "Rust", { command: "+nightly run", rustChannel: "STABLE" });
    const options = { home, env: { RUSTUP_HOME: path.join(home, ".rustup") } };
    const resolved = await resolveRuntimeToolchain(c, options);
    assert.equal(resolved.toolchainPath, path.join(tcRoot, "nightly-test", "bin", "cargo"));
    assert.equal(runPlan(resolved).env.RUSTUP_TOOLCHAIN, "nightly-test");
    assert.equal((debugPlan(resolved).cargo as any).env.RUSTUP_TOOLCHAIN, "nightly-test");
    const explicit = await resolveRuntimeToolchain({ ...c, toolchainPath: path.join(tcRoot, "stable-test", "bin", "cargo") }, options);
    assert.equal(runPlan(explicit).env.RUSTUP_TOOLCHAIN, "stable-test");
    await fs.writeFile(path.join(project, "rust-toolchain.toml"), '[toolchain]\nchannel = "stable"\n');
    const missing = await resolveRuntimeToolchain({ ...c, command: "+missing run" }, options);
    assert.equal(missing.toolchainPath, undefined);
    assert.deepEqual(runPlan(missing).args, ["+missing", "run"]);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});
