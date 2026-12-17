import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ConfigStore } from "../src/store";
import { readIdeaFile, removeIdeaConfig, writeIdea } from "../src/idea";
import { readProjectSdks } from "../src/ideaSdk";
import { expandIdeaMacros, isPathWithin, makeConfig } from "../src/model";
import { clearToolchainProbeCache, probeToolchain } from "../src/toolchains";

test("editing .idea/workspace.xml preserves XML declaration, CDATA PropertiesComponent, comments, and RunManager list cleanly", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "starttool-ws-preserve-"));
  try {
    await fs.mkdir(path.join(tmp, ".idea"), { recursive: true });
    const nativeWorkspace = `<?xml version="1.0" encoding="UTF-8"?>
<project version="4">
  <!-- Managed by IntelliJ IDEA -->
  <component name="ChangeListManager">
    <list default="true" id="abc" name="Changes" comment="" />
  </component>
  <component name="PropertiesComponent"><![CDATA[{
  "keyToString": {
    "nodejs_interpreter_path": "${process.execPath}"
  }
}]]></component>
  <component name="RunManager" selected="Spring Boot.OrderApp">
    <configuration name="OrderApp" type="SpringBootApplicationConfigurationType" factoryName="Spring Boot">
      <module name="order-service" />
      <option name="SPRING_BOOT_MAIN_CLASS" value="com.acme.OrderApp" />
      <option name="VM_PARAMETERS" value="-Xmx512m" />
      <method v="2">
        <option name="Make" enabled="true" />
      </method>
    </configuration>
    <configuration name="Helper" type="Application" factoryName="Application">
      <option name="MAIN_CLASS_NAME" value="com.acme.Helper" />
    </configuration>
    <list>
      <item itemvalue="Spring Boot.OrderApp" />
      <item itemvalue="Application.Helper" />
    </list>
  </component>
</project>`;

    const { configs, selectedName } = readIdeaFile(
      nativeWorkspace,
      tmp,
      path.join(tmp, ".idea", "workspace.xml"),
    );
    assert.equal(selectedName, "OrderApp");
    assert.equal(configs.length, 2);
    assert.equal(configs[0].mainClass, "com.acme.OrderApp");

    // Edit Spring Boot config -> must update SPRING_BOOT_MAIN_CLASS, preserve CDATA, XML declaration, comment, and NOT inject STARTTOOL_CONFIG
    const edited = { ...configs[0], mainClass: "com.acme.OrderV2App", vmArgs: "-Xmx2g" };
    const updatedXml = writeIdea(edited, nativeWorkspace, "OrderApp");
    assert.match(updatedXml, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
    assert.match(updatedXml, /<!\[CDATA\[/);
    assert.match(updatedXml, /Managed by IntelliJ IDEA/);
    assert.match(updatedXml, /SPRING_BOOT_MAIN_CLASS" value="com\.acme\.OrderV2App"/);
    assert.match(updatedXml, /name="Make" enabled="true"/);
    assert.doesNotMatch(updatedXml, /STARTTOOL_CONFIG/);

    // Verify readProjectSdks can still read CDATA PropertiesComponent after round-trip
    await fs.writeFile(path.join(tmp, ".idea", "workspace.xml"), updatedXml, "utf8");
    const sdks = await readProjectSdks(tmp);
    assert.equal(sdks.node.interpreter, process.execPath);

    // Removing a config also cleans JetBrains <list> item without breaking other components
    const removed = removeIdeaConfig(updatedXml, "OrderApp");
    assert.equal(removed.remaining, 1);
    assert.doesNotMatch(removed.xml, /Spring Boot\.OrderApp/);
    assert.match(removed.xml, /Application\.Helper/);
    assert.match(removed.xml, /<!\[CDATA\[/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("Go, npm, Rust, Node, and inline Shell configs emit clean native JetBrains XML without alien options", () => {
  const root = "/workspace/clean";

  // Go: must not pollute with WORKING_DIRECTORY / PROGRAM_PARAMETERS / VM_PARAMETERS / STARTTOOL_CONFIG
  const goXml = writeIdea(makeConfig(root, "go", ".", "GoApi", { goKind: "DIRECTORY", args: "--port 8080", vmArgs: "-race" }));
  assert.doesNotMatch(goXml, /STARTTOOL_CONFIG/);
  assert.doesNotMatch(goXml, /WORKING_DIRECTORY/);
  assert.doesNotMatch(goXml, /PROGRAM_PARAMETERS/);
  assert.doesNotMatch(goXml, /VM_PARAMETERS/);
  assert.match(goXml, /<go_parameters value="-race"/);
  assert.match(goXml, /<parameters value="--port 8080"/);

  // npm: native child elements only, no alien options
  const npmXml = writeIdea(makeConfig(root, "npm", "dev", "WebDev", { packageManager: "pnpm", args: "--host" }));
  assert.doesNotMatch(npmXml, /STARTTOOL_CONFIG/);
  assert.doesNotMatch(npmXml, /VM_PARAMETERS/);
  assert.match(npmXml, /<package-manager value="pnpm"/);

  // Rust: native command & workingDirectory only
  const rustXml = writeIdea(makeConfig(root, "rust", "", "CargoRun", { command: "run --bin api" }));
  assert.doesNotMatch(rustXml, /STARTTOOL_CONFIG/);
  assert.doesNotMatch(rustXml, /VM_PARAMETERS/);
  assert.match(rustXml, /name="workingDirectory" value="file:\/\/\$PROJECT_DIR\$"/);

  // Inline Shell command round-trips via SCRIPT_TEXT
  const shCfg = makeConfig(root, "shell", "", "QuickShell", { command: "echo hello", args: "--verbose" });
  const shXml = writeIdea(shCfg);
  assert.match(shXml, /name="SCRIPT_TEXT" value="echo hello"/);
  assert.match(shXml, /name="EXECUTE_SCRIPT_FILE" value="false"/);
  const shRestored = readIdeaFile(shXml, root, "sh.xml").configs[0];
  assert.equal(shRestored.command, "echo hello");
  assert.equal(shRestored.args, "--verbose");
});

test("ConfigStore with external workspaceState does not pollute .idea/ and ignores unrelated workspace.xml edits", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "starttool-clean-idea-"));
  try {
    await fs.mkdir(path.join(tmp, ".idea"), { recursive: true });
    const wsFile = path.join(tmp, ".idea", "workspace.xml");
    const makeWs = (editorFile: string, vmArgs: string) =>
      `<?xml version="1.0" encoding="UTF-8"?><project version="4"><component name="FileEditorManager"><leaf><file name="${editorFile}"/></leaf></component><component name="RunManager"><configuration name="App" type="Application"><option name="MAIN_CLASS_NAME" value="com.App"/><option name="VM_PARAMETERS" value="${vmArgs}"/></configuration></component></project>`;
    await fs.writeFile(wsFile, makeWs("A.java", "-Xmx1g"), "utf8");

    let savedState = "";
    const store = new ConfigStore([tmp], {
      get: () => savedState,
      set: (id) => {
        savedState = id;
      },
    });
    await store.initialize();
    assert.equal(store.configs.length, 1);
    await store.select(store.configs[0].id);
    assert.equal(savedState, store.configs[0].id);

    // Must NOT create .idea/starttool-state.json when external stateStorage is used
    const hasStateFile = await fs
      .access(path.join(tmp, ".idea", "starttool-state.json"))
      .then(() => true)
      .catch(() => false);
    assert.equal(hasStateFile, false);

    // JetBrains switching open tabs in workspace.xml must report changed = false
    await fs.writeFile(wsFile, makeWs("B.java", "-Xmx1g"), "utf8");
    assert.equal(await store.reload(), false);

    // Actual RunManager edit in workspace.xml must report changed = true
    await fs.writeFile(wsFile, makeWs("B.java", "-Xmx2g"), "utf8");
    assert.equal(await store.reload(), true);
    assert.equal(store.configs[0].vmArgs, "-Xmx2g");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("probeToolchain caches by binary mtime and avoids redundant subprocess spawns", { skip: process.platform === "win32" }, async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "starttool-probe-cache-"));
  try {
    const countFile = path.join(tmp, "count.txt");
    const fakeGo = path.join(tmp, "go");
    await fs.writeFile(
      fakeGo,
      `#!/bin/sh\necho x >> "${countFile}"\necho "go version go1.24.3 darwin/arm64"\n`,
      { mode: 0o755 },
    );
    clearToolchainProbeCache();
    assert.equal(await probeToolchain("go", fakeGo), "1.24.3");
    assert.equal(await probeToolchain("go", fakeGo), "1.24.3");
    assert.equal(await probeToolchain("go", fakeGo), "1.24.3");
    const runsBeforeClear = (await fs.readFile(countFile, "utf8")).trim().split("\n").length;
    assert.equal(runsBeforeClear, 1);

    clearToolchainProbeCache();
    assert.equal(await probeToolchain("go", fakeGo), "1.24.3");
    const runsAfterClear = (await fs.readFile(countFile, "utf8")).trim().split("\n").length;
    assert.equal(runsAfterClear, 2);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("expandIdeaMacros normalizes Windows file:/// URIs and isPathWithin checks containment safely", () => {
  assert.equal(expandIdeaMacros("/work", "file:///C:/Users/dev/go"), "C:/Users/dev/go");
  assert.equal(expandIdeaMacros("/work", "file:///usr/local/go"), "/usr/local/go");
  assert.equal(isPathWithin("/work/app/src", "/work/app"), true);
  assert.equal(isPathWithin("/work/app-other/src", "/work/app"), false);
});

test("large workspace.xml slices RunManager without altering unrelated components", () => {
  const padding = `<!-- ${"x".repeat(70_000)} -->`;
  const workspaceXml = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<project version="4">`,
    `  <component name="PropertiesComponent"><![CDATA[{"key":"value"}]]></component>`,
    `  ${padding}`,
    `  <component name="RunManager" selected="Application.Main">`,
    `    <configuration name="Main" type="Application" factoryName="Application">`,
    `      <option name="MAIN_CLASS_NAME" value="com.example.Main" />`,
    `    </configuration>`,
    `  </component>`,
    `</project>`,
  ].join("\n");

  const parsed = readIdeaFile(workspaceXml, "/work", "/work/.idea/workspace.xml");
  assert.equal(parsed.selectedName, "Main");
  assert.equal(parsed.configs.length, 1);
  assert.equal(parsed.configs[0].mainClass, "com.example.Main");

  const updated = writeIdea({ ...parsed.configs[0], args: "--port=8080" }, workspaceXml, "Main");
  assert.ok(updated.includes(padding), "unrelated XML sections must remain byte-for-byte untouched");
  assert.ok(updated.includes(`<![CDATA[{"key":"value"}]]>`));
  const reparsed = readIdeaFile(updated, "/work", "/work/.idea/workspace.xml");
  assert.equal(reparsed.configs[0].args, "--port=8080");

  const removed = removeIdeaConfig(updated, "Main");
  assert.equal(removed.remaining, 0);
  assert.ok(removed.xml.includes(padding));
});
