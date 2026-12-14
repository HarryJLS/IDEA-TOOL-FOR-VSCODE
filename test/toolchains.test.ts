import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { scanToolchains, resolveToolchain, probeToolchain, expandToolchainPath } from "../src/toolchains";
import { makeConfig } from "../src/model";
import { debugPlan, runPlan } from "../src/launchPlan";
import { readIdea, readOwnFields, writeIdea } from "../src/idea";
import {
  readGoSdkList,
  readIdeaJdkTable,
  readIdeaNodeInterpreters,
  readProjectSdks,
  resolveRuntimeToolchain,
} from "../src/ideaSdk";

test("system and saved paths merge by real executable and missing custom paths remain visible", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "starttool-scan-"));
  try {
    const bin = path.join(home, ".nvm", "versions", "node", "v22.0.0", "bin");
    await fs.mkdir(bin, { recursive: true });
    await fs.symlink(process.execPath, path.join(bin, "node"));
    const items = await scanToolchains({ node: [bin, path.join(home, "missing-node")] }, {
      home, env: { PATH: bin }, system: false,
    });
    const valid = items.filter(item => item.kind === "node" && !item.error);
    assert.equal(valid.length, 1);
    assert.equal(valid[0].path, await fs.realpath(process.execPath));
    assert.equal(valid[0].version, process.versions.node);
    assert.deepEqual(new Set(valid[0].sources), new Set(["自定义", "PATH", "nvm"]));
    assert.match(items.find(item => item.error)!.error!, /找不到/);
    assert.equal(await resolveToolchain("node", path.dirname(process.execPath)), await fs.realpath(process.execPath));
    await assert.rejects(probeToolchain("go", process.execPath), /无法检测版本|不是有效/);
    assert.equal(expandToolchainPath("~/sdk", home), path.join(home, "sdk"));
    assert.throws(() => expandToolchainPath("relative/sdk"), /绝对路径/);
  } finally { await fs.rm(home, { recursive: true, force: true }); }
});

test("JAVA_HOME and official Go and rustup installations are discovered with actual versions", { skip: process.platform === "win32" }, async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "starttool-official-"));
  try {
    const jdk = path.join(home, "custom-jdk");
    const go = path.join(home, "sdk", "go1.23.0");
    const rust = path.join(home, ".rustup", "toolchains", "stable-test");
    for (const [directory, name, output] of [
      [jdk, "java", 'openjdk version "21.0.4"'],
      [go, "go", "go version go1.23.0 test/test"],
      [rust, "cargo", "cargo 1.82.0 (test)"],
      [rust, "rustc", "rustc 1.82.0 (test)"],
    ]) {
      await fs.mkdir(path.join(directory, "bin"), { recursive: true });
      await fs.writeFile(path.join(directory, "bin", name), `#!/bin/sh\nprintf '%s\\n' '${output}'\n`, { mode: 0o755 });
    }
    const items = await scanToolchains({}, { home, env: { JAVA_HOME: jdk }, system: false });
    assert.equal(items.find(item => item.kind === "java")?.version, "21.0.4");
    assert.equal(items.find(item => item.kind === "go")?.version, "1.23.0");
    assert.equal(items.find(item => item.kind === "rust")?.version, "1.82.0");
  } finally { await fs.rm(home, { recursive: true, force: true }); }
});

test("selected versions reach execution, debugger and build environments without changing defaults", () => {
  const root = path.resolve(os.tmpdir(), "starttool-plans");
  const executable = (kind: string, name: string) => path.join(root, kind, "bin", name);
  for (const [kind, name] of [["go", "go"], ["rust", "cargo"], ["node", "node"], ["python", "python"]] as const) {
    const c = makeConfig(root, kind, "app", "App", { toolchainPath: executable(kind, name), env: { KEEP: "yes" } });
    assert.equal(runPlan(c).executable, c.toolchainPath);
    assert.equal(runPlan(c).env.KEEP, "yes");
    assert.equal(runPlan(c).env.PATH.split(path.delimiter)[0], path.dirname(c.toolchainPath!));
    const xml = writeIdea(c);
    assert.equal(readOwnFields(xml, readIdea(xml, root, "config.xml"))[0].toolchainPath, c.toolchainPath);
    const debug = debugPlan(c);
    assert.equal((debug.env as any).KEEP, "yes");
    if (kind === "go") {
      assert.equal((debug.env as any).GOROOT, path.join(root, "go"));
      assert.equal((debug.env as any).GOTOOLCHAIN, "local");
    }
    if (kind === "rust") assert.deepEqual((debug.cargo as any).env, debug.env);
    if (kind === "node") assert.equal(debug.runtimeExecutable, c.toolchainPath);
    if (kind === "python") assert.equal(debug.python, c.toolchainPath);
  }
  const java = makeConfig(root, "java", "", "Java", { toolchainPath: executable("jdk21", "java") });
  assert.equal(debugPlan(java).javaExec, java.toolchainPath);
  const javaXml = writeIdea(java);
  assert.match(javaXml, /ALTERNATIVE_JRE_PATH_ENABLED" value="true"/);
  assert.match(javaXml, /ALTERNATIVE_JRE_PATH" value="[^"]*jdk21"/);
  const restored = readOwnFields(javaXml, readIdea(javaXml, root, "java.xml"))[0];
  assert.equal(restored.javaSdk, path.join(root, "jdk21"));
  assert.doesNotMatch(writeIdea(makeConfig(root, "java", "", "DefaultJava")), /ALTERNATIVE_JRE_PATH_ENABLED/);
  const frontend = makeConfig(root, "npm", "dev", "Vue", { toolchainPath: executable("node22", "node"), packageManager: "pnpm" });
  assert.match(runPlan(frontend).executable, /pnpm/);
  assert.equal((debugPlan(frontend).env as any).PATH.split(path.delimiter)[0], path.join(root, "node22", "bin"));
  const ts = makeConfig(root, "typescript", "app.ts", "TS", {
    toolchainPath: executable("node22", "node"), interpreter: "/old/node", packageManager: "bun",
  });
  assert.match(runPlan(ts).executable, /npx/);
  assert.match(String(debugPlan(ts).runtimeExecutable), /npx/);
  assert.equal(runPlan(ts).env.PATH.split(path.delimiter)[0], path.join(root, "node22", "bin"));
  assert.equal(runPlan(makeConfig(root, "go", ".", "Default")).executable, "go");
});

test("Java configurations round-trip IDEA native named and path JRE selections without dropping build steps", () => {
  const root = path.resolve(os.tmpdir(), "starttool-sdk-isolation");
  for (const nativeJre of ["corretto-17", path.join(root, "jdk17")]) {
    const original = `<component name="ProjectRunConfigurationManager"><configuration name="App" type="Application"><option name="MAIN_CLASS_NAME" value="com.App"/><option name="ALTERNATIVE_JRE_PATH_ENABLED" value="true"/><option name="ALTERNATIVE_JRE_PATH" value="${nativeJre}"/><method v="2"><option name="Make" enabled="true"/></method></configuration></component>`;
    const imported = readIdea(original, root, "App.xml")[0];
    assert.equal(imported.javaSdk, nativeJre);
    const selected = { ...imported, javaSdk: path.join(root, "jdk21") };
    const xml = writeIdea(selected, original);
    assert.match(xml, /name="ALTERNATIVE_JRE_PATH_ENABLED" value="true"/);
    assert(xml.includes(`name="ALTERNATIVE_JRE_PATH" value="${path.join(root, "jdk21")}"`));
    assert.match(xml, /name="Make" enabled="true"/);
    const restored = readOwnFields(xml, readIdea(xml, root, "App.xml"))[0];
    assert.equal(restored.javaSdk, path.join(root, "jdk21"));
    const cleared = writeIdea({ ...restored, javaSdk: undefined }, xml);
    assert.match(cleared, /name="ALTERNATIVE_JRE_PATH_ENABLED" value="false"/);
    assert.equal(readOwnFields(cleared, readIdea(cleared, root, "App.xml"))[0].javaSdk, undefined);
  }
});

test("Go projects inherit .idea GOROOT/Go SDK, read GoLand go.sdk.xml, and allow per-config compiler override", { skip: process.platform === "win32" }, async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "starttool-go-idea-"));
  try {
    const project = path.join(tmp, "go-app");
    const goBrew = path.join(tmp, "homebrew-go");
    const goOverride = path.join(tmp, "sdk", "go1.27.5");
    await fs.mkdir(path.join(project, ".idea"), { recursive: true });
    await fs.mkdir(path.join(goBrew, "libexec", "bin"), { recursive: true });
    await fs.mkdir(path.join(goOverride, "bin"), { recursive: true });
    await fs.writeFile(path.join(goBrew, "libexec", "bin", "go"), "#!/bin/sh\necho 'go version go1.24.2 darwin/arm64'\n", { mode: 0o755 });
    await fs.writeFile(path.join(goOverride, "bin", "go"), "#!/bin/sh\necho 'go version go1.27.5 darwin/arm64'\n", { mode: 0o755 });
    await fs.writeFile(path.join(project, "go.mod"), "module example.com/demo\n\ngo 1.24.2\n");
    await fs.writeFile(
      path.join(project, ".idea", "workspace.xml"),
      `<project version="4"><component name="GOROOT" url="file://${path.join(goBrew, "libexec")}" /></project>`,
    );

    // GoLand global go.sdk.xml parser
    const goSdkXml = `<application><component name="GoSdkList"><sdk-url><set><option value="file://${goBrew}" /></set></sdk-url></component></application>`;
    assert.deepEqual(readGoSdkList(goSdkXml), [goBrew]);
    assert.equal(await resolveToolchain("go", goBrew), await fs.realpath(path.join(goBrew, "libexec", "bin", "go")));

    // Project .idea discovery
    const sdks = await readProjectSdks(project);
    assert.equal(sdks.go.goroot, path.join(goBrew, "libexec"));
    assert.equal(sdks.go.goModVersion, "go 1.24.2");

    // Inherit project GOROOT when config has no explicit toolchainPath
    const baseCfg = makeConfig(project, "go", ".", "Go Server");
    const inherited = await resolveRuntimeToolchain(baseCfg);
    assert.equal(inherited.toolchainPath, await fs.realpath(path.join(goBrew, "libexec", "bin", "go")));
    assert.equal(runPlan(inherited).env.GOROOT, await fs.realpath(path.join(goBrew, "libexec")));
    assert.equal(runPlan(inherited).env.GOTOOLCHAIN, "local");
    assert.equal((debugPlan(inherited).env as any).GOROOT, await fs.realpath(path.join(goBrew, "libexec")));

    // Per-config Go version override takes priority and round-trips through GoLand XML
    const goXml = `<component name="ProjectRunConfigurationManager"><configuration name="Go Server" type="GoApplicationRunConfiguration" factoryName="Go Application"><module name="go-app"/><kind value="DIRECTORY"/><directory value="$PROJECT_DIR$/cmd/api"/><working_directory value="$PROJECT_DIR$"/><go_parameters value="-race"/><parameters value="--port 8080"/></configuration></component>`;
    const imported = readIdea(goXml, project, "go.xml")[0];
    assert.equal(imported.module, "go-app");
    const withOverride = { ...imported, toolchainPath: path.join(goOverride, "bin", "go") };
    const savedXml = writeIdea(withOverride, goXml);
    assert.match(savedXml, /<module name="go-app"/);
    assert.match(savedXml, /<go_parameters value="-race"/);
    const reloaded = readOwnFields(savedXml, readIdea(savedXml, project, "go.xml"))[0];
    assert.equal(reloaded.toolchainPath, path.join(goOverride, "bin", "go"));
    const resolvedOverride = await resolveRuntimeToolchain(reloaded);
    assert.equal(resolvedOverride.toolchainPath, await fs.realpath(path.join(goOverride, "bin", "go")));
    assert.equal(runPlan(resolvedOverride).env.GOROOT, await fs.realpath(goOverride));

    // Missing .idea GOROOT (e.g. from another machine) falls back cleanly without throwing
    await fs.writeFile(
      path.join(project, ".idea", "workspace.xml"),
      `<project version="4"><component name="GOROOT" url="file:///nonexistent/go1.20" /></project>`,
    );
    const fallback = await resolveRuntimeToolchain(baseCfg);
    assert.equal(fallback.toolchainPath, undefined);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("Python, Node/npm and Rust preserve .idea native SDK fields and discover workspace venv / rustup toolchains", { skip: process.platform === "win32" }, async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "starttool-multi-idea-"));
  try {
    const project = path.join(tmp, "app");
    const sysPyBin = path.join(tmp, "sys-py", "bin");
    const venvBin = path.join(project, ".venv", "bin");
    const rustNightlyBin = path.join(tmp, ".rustup", "toolchains", "nightly-aarch64-apple-darwin", "bin");
    await fs.mkdir(path.join(project, ".idea"), { recursive: true });
    await fs.mkdir(sysPyBin, { recursive: true });
    await fs.mkdir(venvBin, { recursive: true });
    await fs.mkdir(rustNightlyBin, { recursive: true });

    await fs.writeFile(path.join(sysPyBin, "python3"), "#!/bin/sh\necho 'Python 3.12.4'\n", { mode: 0o755 });
    // Symlink venv python to system python — scanner must keep .venv distinct!
    await fs.symlink(path.join(sysPyBin, "python3"), path.join(venvBin, "python3"));
    await fs.writeFile(path.join(rustNightlyBin, "cargo"), "#!/bin/sh\necho 'cargo 1.85.0-nightly'\n", { mode: 0o755 });
    await fs.writeFile(path.join(rustNightlyBin, "rustc"), "#!/bin/sh\necho 'rustc 1.85.0-nightly'\n", { mode: 0o755 });
    await fs.writeFile(path.join(project, "rust-toolchain.toml"), '[toolchain]\nchannel = "nightly"\n');
    await fs.writeFile(
      path.join(project, ".idea", "workspace.xml"),
      `<project version="4"><component name="PropertiesComponent"><![CDATA[{"keyToString":{"nodejs_interpreter_path":"${process.execPath}"}}]]></component></project>`,
    );

    const scanned = await scanToolchains({}, {
      home: tmp,
      env: { PATH: sysPyBin, RUSTUP_HOME: path.join(tmp, ".rustup") },
      system: false,
      roots: [project],
    });
    const pyItems = scanned.filter((item) => item.kind === "python");
    assert.equal(pyItems.length, 2);
    assert(pyItems.some((item) => item.path === path.join(venvBin, "python3") && item.sources.includes("项目虚拟环境")));

    // PyCharm SDK_HOME round-trip with $PROJECT_DIR$
    const pyXml = `<component name="ProjectRunConfigurationManager"><configuration name="API" type="PythonConfigurationType"><option name="SCRIPT_NAME" value="$PROJECT_DIR$/app.py"/><option name="SDK_HOME" value="$PROJECT_DIR$/.venv/bin/python3"/></configuration></component>`;
    const pyImported = readIdea(pyXml, project, "py.xml")[0];
    assert.equal(pyImported.toolchainPath, path.join(venvBin, "python3"));
    const pyWritten = writeIdea(pyImported, pyXml);
    assert.match(pyWritten, /name="SDK_HOME" value="\$PROJECT_DIR\$\/\.venv\/bin\/python3"/);

    // WebStorm npm node-interpreter + workspace.xml PropertiesComponent inheritance
    const npmXml = `<component name="ProjectRunConfigurationManager"><configuration name="Dev" type="js.build_tools.npm"><package-json value="$PROJECT_DIR$/package.json"/><node-interpreter value="project"/><scripts><script value="dev"/></scripts></configuration></component>`;
    const npmImported = readIdea(npmXml, project, "npm.xml")[0];
    assert.equal(npmImported.toolchainPath, undefined);
    const npmResolved = await resolveRuntimeToolchain(npmImported);
    assert.equal(npmResolved.toolchainPath, await fs.realpath(process.execPath));
    const npmOverrideXml = writeIdea({ ...npmImported, toolchainPath: process.execPath }, npmXml);
    assert(npmOverrideXml.includes(`<node-interpreter value="${process.execPath}"`));

    // RustRover channel + rust-toolchain.toml + RUSTUP_TOOLCHAIN env
    const cargoXml = `<component name="ProjectRunConfigurationManager"><configuration name="Run" type="CargoCommandRunConfiguration"><option name="command" value="run"/><option name="channel" value="NIGHTLY"/></configuration></component>`;
    const rustImported = readIdea(cargoXml, project, "cargo.xml")[0];
    assert.equal(rustImported.rustChannel, "NIGHTLY");
    const rustResolved = await resolveRuntimeToolchain(rustImported, {
      home: tmp,
      env: { RUSTUP_HOME: path.join(tmp, ".rustup") },
    });
    assert.equal(rustResolved.toolchainPath, path.join(rustNightlyBin, "cargo"));
    assert.equal(runPlan(rustResolved).env.RUSTUP_TOOLCHAIN, "nightly-aarch64-apple-darwin");
    assert.equal((debugPlan(rustResolved).cargo as any).env.RUSTUP_TOOLCHAIN, "nightly-aarch64-apple-darwin");

    // JetBrains jdk.table.xml & nodejs.xml parsers
    const jdkTableXml = `<application><component name="ProjectJdkTable"><jdk><name value="Go 1.24"/><type value="Go SDK"/><version value="1.24.2"/><homePath value="/opt/go"/></jdk><jdk><name value="Py313"/><type value="Python SDK"/><version value="Python 3.13"/><homePath value="/opt/miniconda3/bin/python"/></jdk></component></application>`;
    const parsedTable = readIdeaJdkTable(jdkTableXml);
    assert.equal(parsedTable.length, 2);
    assert.equal(parsedTable[0].kind, "go");
    assert.equal(parsedTable[1].kind, "python");
    const nodejsXml = `<application><component name="NodeJsLocalInterpreterManager"><local-interpreter path="/usr/local/bin/node" /></component></application>`;
    assert.deepEqual(readIdeaNodeInterpreters(nodejsXml), ["/usr/local/bin/node"]);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("GoLand PACKAGE config with fallback directory resolves package target and local Delve directory; Rust cargo shim avoids overriding RUSTC", { skip: process.platform === "win32" }, async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "starttool-real-regressions-"));
  try {
    const goProj = path.join(tmp, "go_demo");
    await fs.mkdir(path.join(goProj, "cmd", "server"), { recursive: true });
    await fs.writeFile(path.join(goProj, "go.mod"), "module gin-hello-world\n\ngo 1.24.2\n");
    const golandPkgXml = `<component name="RunManager"><configuration name="go build gin-hello-world/cmd/server" type="GoApplicationRunConfiguration" factoryName="Go Application"><module name="go_demo" /><working_directory value="$PROJECT_DIR$" /><kind value="PACKAGE" /><package value="gin-hello-world/cmd/server" /><directory value="$PROJECT_DIR$" /></configuration></component>`;
    const parsedGo = readIdea(golandPkgXml, goProj, "workspace.xml")[0];
    assert.equal(parsedGo.goKind, "PACKAGE");
    assert.equal(parsedGo.entry, "gin-hello-world/cmd/server");
    assert.deepEqual(runPlan(parsedGo).args, ["run", "gin-hello-world/cmd/server"]);
    assert.equal(debugPlan(parsedGo).program, path.join(goProj, "cmd", "server"));

    // Rust ~/.cargo/bin/cargo shim should not force RUSTC so rustup proxy keeps working
    const cargoShimCfg = makeConfig(tmp, "rust", "src/main.rs", "Run", {
      toolchainPath: path.join(tmp, ".cargo", "bin", "cargo"),
    });
    assert.equal(runPlan(cargoShimCfg).env.RUSTC, undefined);

    // Python path-like project-jdk-name in .idea/misc.xml works even without PyCharm jdk.table.xml
    const pyProj = path.join(tmp, "py_demo");
    const venvBin = path.join(pyProj, ".venv", "bin");
    await fs.mkdir(path.join(pyProj, ".idea"), { recursive: true });
    await fs.mkdir(venvBin, { recursive: true });
    await fs.writeFile(path.join(venvBin, "python"), "#!/bin/sh\necho 'Python 3.11.0'\n", { mode: 0o755 });
    await fs.writeFile(
      path.join(pyProj, ".idea", "misc.xml"),
      `<project version="4"><component name="ProjectRootManager" version="2" project-jdk-name="${path.join(pyProj, ".venv")}" project-jdk-type="Python SDK" /></project>`,
    );
    const pyCfg = makeConfig(pyProj, "python", "main.py", "Main");
    const resolvedPy = await resolveRuntimeToolchain(pyCfg, { configRoots: [] });
    assert.equal(resolvedPy.toolchainPath, path.join(venvBin, "python"));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
