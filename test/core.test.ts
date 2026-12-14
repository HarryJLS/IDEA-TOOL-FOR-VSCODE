import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ConfigStore } from "../src/store";
import {
  readIdea,
  readIdeaSelectedName,
  readOwnFields,
  writeIdea,
} from "../src/idea";
import {
  configId,
  identity,
  makeConfig,
  parseEnvFile,
  splitArgs,
} from "../src/model";
import { discoverFile } from "../src/discovery";
import { runPlan, debugPlan } from "../src/launchPlan";
const root = "/workspace/demo";
const javaXml = `<project version="4"><component name="Other"><option name="KEEP" value="yes" /></component><component name="RunManager"><configuration name="Web" type="SpringBootApplication" factoryName="Spring Boot"><option name="MAIN_CLASS_NAME" value="com.example.Web"/><option name="VM_PARAMETERS" value="-Xmx1g -Dname=&quot;Hello World&quot;"/><option name="PROGRAM_PARAMETERS" value="--port 8080"/><option name="WORKING_DIRECTORY" value="$PROJECT_DIR$"/><module name="demo"/><envs><env name="TOKEN" value="a&amp;b&lt;c"/></envs><method v="2"><option name="Make" enabled="true"/></method></configuration><configuration name="Other app" type="Application"><option name="MAIN_CLASS_NAME" value="com.example.Other"/></configuration></component></project>`;

test("imports IDEA workspace Java, JVM arguments and escaped environment", () => {
  const configs = readIdea(javaXml, root, "workspace.xml");
  assert.equal(configs.length, 2);
  const c = configs[0];
  assert.equal(c.kind, "java");
  assert.equal(c.mainClass, "com.example.Web");
  assert.equal(c.cwd, root);
  assert.equal(c.module, "demo");
  assert.equal(c.env.TOKEN, "a&b<c");
  assert.equal(c.vmArgs, '-Xmx1g -Dname="Hello World"');
});
test("edits and renames a workspace configuration without losing other components or build steps", () => {
  const c = readIdea(javaXml, root, "workspace.xml")[0];
  c.name = "Renamed";
  c.vmArgs = "-Xmx2g";
  c.env.TOKEN = 'new<&"';
  const xml = writeIdea(c, javaXml, "Web");
  const configs = readIdea(xml, root, "workspace.xml");
  assert.equal(configs.length, 2);
  assert.equal(configs[0].name, "Renamed");
  assert.equal(configs[0].env.TOKEN, 'new<&"');
  assert.equal(configs[0].vmArgs, "-Xmx2g");
  assert.match(xml, /name="KEEP"/);
  assert.match(xml, /name="Make"/);
});
test("rejects malformed XML", () =>
  assert.throws(() =>
    readIdea("<component><configuration></component>", root, "bad.xml"),
  ));
test("native Java and Python and custom configurations round trip plugin debug fields", () => {
  for (const kind of ["java", "python", "npm", "go", "shell"] as const) {
    const c = makeConfig(
      root,
      kind,
      kind === "npm" ? "dev" : "app.py",
      "Entry",
      {
        mainClass: kind === "java" ? "com.App" : undefined,
        env: { KEY: '&<"' },
        debug: { stopOnEntry: true },
        args: '"hello world"',
        vmArgs: "-Xmx1g",
      },
    );
    const xml = writeIdea(c);
    const loaded = readOwnFields(xml, readIdea(xml, root, "entry.xml"))[0];
    assert.equal(loaded.kind, kind);
    assert.deepEqual(loaded.debug, { stopOnEntry: true });
    assert.equal(loaded.env.KEY, '&<"');
  }
});
test("identifies Rust binary in Cargo project and its line", () => {
  const text = "//! web\n#[tokio::main]\nasync fn main() {}";
  const entries = discoverFile(
    root,
    path.join(root, "src/main.rs"),
    text,
    '[package]\nname="web"\nversion="0.1.0"',
    path.join(root, "Cargo.toml"),
  );
  assert.equal(entries.length, 1);
  assert.equal(entries[0].line, 2);
  assert.equal(entries[0].config.bin, "web");
  assert.equal(entries[0].config.package, "web");
  assert.equal(
    discoverFile(
      root,
      path.join(root, "src/lib.rs"),
      "fn main() {}",
      '[package]\nname="web"',
      path.join(root, "Cargo.toml"),
    ).length,
    0,
  );
});
test("identifies named and explicit Rust bins", () => {
  const manifest =
    '[package]\nname="web"\n[[bin]]\nname="custom"\npath="tools/server.rs"';
  assert.equal(
    discoverFile(
      root,
      path.join(root, "tools/server.rs"),
      "fn main() {}",
      manifest,
      path.join(root, "Cargo.toml"),
    )[0].config.bin,
    "custom",
  );
  assert.equal(
    discoverFile(
      root,
      path.join(root, "src/bin/api/main.rs"),
      "fn main() {}",
      manifest,
      path.join(root, "Cargo.toml"),
    )[0].config.bin,
    "api",
  );
});
test("recognizes Spring Boot, FastAPI, Flask, npm and Go entry points", () => {
  const java = discoverFile(
    root,
    path.join(root, "Web.java"),
    "package com.example;\n@SpringBootApplication\npublic class Web {\npublic static void main(String[] args) {}\n}",
  )[0];
  assert.equal(java.config.mainClass, "com.example.Web");
  assert.equal(java.line, 3);
  const fastapi = discoverFile(
    root,
    path.join(root, "api/app.py"),
    "from fastapi import FastAPI\napp = FastAPI()",
  )[0];
  assert.equal(fastapi.config.pythonModule, "uvicorn");
  assert.equal(fastapi.config.args, "app:app --reload");
  assert.equal(fastapi.line, 1);
  const flask = discoverFile(
    root,
    path.join(root, "app.py"),
    "from flask import Flask\napp = Flask(__name__)",
  )[0];
  assert.equal(flask.config.pythonModule, "flask");
  const npm = discoverFile(
    root,
    path.join(root, "package.json"),
    JSON.stringify({
      name: "web",
      scripts: { dev: "vite", test: "vitest", start: "node server.js" },
    }),
  );
  assert.deepEqual(
    npm.map((e) => e.config.entry),
    ["dev", "start"],
  );
  const go = discoverFile(
    root,
    path.join(root, "cmd/web/main.go"),
    "package main\nfunc main() {}",
  )[0];
  assert.equal(go.config.cwd, "cmd/web");
  assert.equal(go.config.entry, ".");
});
test("canonical identity matches imported and detected files; settings do not change identity", () => {
  const a = makeConfig(root, "python", "app.py", "A");
  const b = makeConfig(root, "python", root + "/app.py", "B", {
    cwd: root,
    args: "--port 8888",
    env: { PORT: "8888" },
  });
  assert.equal(identity(a), identity(b));
  assert.equal(configId(a), configId(b));
  const cargo = makeConfig(root, "rust", "src/main.rs", "web", {
    package: "web",
    bin: "web",
  });
  const imported = makeConfig(root, "rust", "", "web", {
    cwd: root,
    package: "web",
    bin: "web",
    command: "run --package web --bin web",
  });
  assert.equal(identity(cargo), identity(imported));
  const java = makeConfig(root, "java", "src/Web.java", "Web", {
    mainClass: "com.example.Web",
  });
  assert.equal(
    identity(java),
    identity(readIdea(javaXml, root, "workspace.xml")[0]),
  );
});
test("keeps distinct FastAPI apps in the same folder", () => {
  const a = makeConfig(root, "python", "a.py", "A", {
    pythonModule: "uvicorn",
    args: "a:app --reload",
  });
  const b = makeConfig(root, "python", "b.py", "B", {
    pythonModule: "uvicorn",
    args: "b:app --reload",
  });
  assert.notEqual(identity(a), identity(b));
});
test("arguments preserve quoted spaces, empty values and Windows paths", () => {
  assert.deepEqual(
    splitArgs('--name "Hello World" --empty "" --path C:\\work\\app'),
    ["--name", "Hello World", "--empty", "", "--path", "C:\\work\\app"],
  );
  assert.deepEqual(splitArgs("'a b' x\\ y"), ["a b", "x y"]);
  assert.throws(() => splitArgs('"unclosed'));
});
test("run and debug plans forward env, arguments, JVM settings and cargo target", () => {
  const rust = makeConfig(root, "rust", "src/main.rs", "web", {
    bin: "web",
    package: "web",
    args: "--port 8080",
    env: { PORT: "8080" },
  });
  assert.deepEqual(runPlan(rust).args, [
    "run",
    "--package",
    "web",
    "--bin",
    "web",
    "--",
    "--port",
    "8080",
  ]);
  assert.deepEqual((debugPlan(rust).cargo as any).args, [
    "build",
    "--package",
    "web",
    "--bin",
    "web",
  ]);
  const java = makeConfig(root, "java", "", "web", {
    mainClass: "com.Web",
    vmArgs: "-Xmx2g",
    env: { KEY: "value" },
  });
  assert.equal(debugPlan(java).vmArgs, "-Xmx2g");
  assert.deepEqual(debugPlan(java).env, java.env);
  const py = makeConfig(root, "python", "app.py", "api", {
    pythonModule: "uvicorn",
    args: "app:app --reload",
  });
  assert.deepEqual(runPlan(py).args, ["-m", "uvicorn", "app:app", "--reload"]);
  assert.equal(debugPlan(py).module, "uvicorn");
});
test("initializes .idea and ignore once; repeated and concurrent entry clicks preserve settings", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "starttool-test-"));
  try {
    const store = new ConfigStore([tmp]);
    await store.initialize();
    await store.initialize();
    assert.equal(
      (await fs.readFile(path.join(tmp, ".gitignore"), "utf8")).match(
        /^\.idea\/$/gm,
      )?.length,
      1,
    );
    const entry = makeConfig(tmp, "python", "app.py", "web");
    const saved = await store.save({
      ...entry,
      args: "--port 8080",
      vmArgs: "-Xmx1g",
      env: { KEY: "configured" },
    });
    const again = await store.save(entry);
    assert.equal(again.id, saved.id);
    assert.equal(again.args, "--port 8080");
    assert.deepEqual(again.env, { KEY: "configured" });
    await Promise.all([
      store.save(entry),
      store.save(entry),
      store.save(entry),
    ]);
    assert.equal(
      (await fs.readdir(path.join(tmp, ".idea/runConfigurations"))).length,
      1,
    );
    await store.reload();
    assert.equal(store.configs.length, 1);
    assert.equal(store.configs[0].args, "--port 8080");
    assert.equal(store.selected, saved.id);
    const edited = await store.save(
      { ...store.configs[0], name: "renamed", args: "--port 9000" },
      saved.id,
    );
    await store.reload();
    assert.equal(store.configs[0].name, "renamed");
    assert.equal(store.configs[0].args, "--port 9000");
    assert.equal(edited.id, saved.id);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
test("imports existing workspace and .run; saving a duplicate leaves native file untouched", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "starttool-idea-"));
  try {
    await fs.mkdir(path.join(tmp, ".idea"), { recursive: true });
    await fs.mkdir(path.join(tmp, ".run"));
    const original = javaXml.replaceAll(root, tmp);
    await fs.writeFile(path.join(tmp, ".idea/workspace.xml"), original);
    await fs.writeFile(
      path.join(tmp, ".run/api.run.xml"),
      '<component name="ProjectRunConfigurationManager"><configuration name="api" type="PythonConfigurationType"><option name="SCRIPT_NAME" value="$PROJECT_DIR$/api.py"/></configuration></component>',
    );
    const store = new ConfigStore([tmp]);
    await store.initialize();
    assert.equal(store.configs.length, 3);
    const detected = makeConfig(tmp, "java", "src/Web.java", "Web", {
      mainClass: "com.example.Web",
    });
    const same = await store.save(detected);
    assert.equal(same.vmArgs, '-Xmx1g -Dname="Hello World"');
    assert.equal(
      await fs.readFile(path.join(tmp, ".idea/workspace.xml"), "utf8"),
      original,
    );
    assert.equal(
      (await fs.readdir(path.join(tmp, ".idea/runConfigurations"))).length,
      0,
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
test("imports real WebStorm Node attributes and npm child values and writes edits back", () => {
  const xml =
    '<component name="ProjectRunConfigurationManager"><configuration name="Node" type="NodeJSConfigurationType" path-to-js-file="$PROJECT_DIR$/server.js" working-dir="$PROJECT_DIR$" node-parameters="--inspect" application-parameters="--port 3000"/><configuration name="Dev" type="js.build_tools.npm"><package-json value="$PROJECT_DIR$/web/package.json"/><command value="run"/><scripts><script value="dev"/></scripts><arguments value="--host 0.0.0.0"/></configuration></component>';
  const [node, npm] = readIdea(xml, root, "Web.xml");
  assert.equal(node.entry, root + "/server.js");
  assert.equal(node.args, "--port 3000");
  assert.equal(node.vmArgs, "--inspect");
  assert.equal(npm.cwd, root + "/web");
  assert.equal(npm.entry, "dev");
  assert.equal(npm.args, "--host 0.0.0.0");
  node.args = "--port 4000";
  node.vmArgs = "--max-old-space-size=4096";
  const updated = writeIdea(node, xml, "Node");
  assert.match(updated, /application-parameters="--port 4000"/);
  assert.equal(
    readIdea(updated, root, "Web.xml")[0].vmArgs,
    "--max-old-space-size=4096",
  );
});
test("imports official Spring Boot type, Go child targets, and skips IDEA default templates", () => {
  const xml =
    '<component name="ProjectRunConfigurationManager"><configuration name="Template" type="Application" default="true"/><configuration name="Spring" type="SpringBootApplicationConfigurationType"><option name="MAIN_CLASS_NAME" value="com.App"/></configuration><configuration name="Go" type="GoApplicationRunConfiguration"><kind value="DIRECTORY"/><directory value="$PROJECT_DIR$/cmd/api"/><working_directory value="$PROJECT_DIR$"/><parameters value="--port 8080"/></configuration></component>';
  const [spring, go] = readIdea(xml, root, "native.xml");
  assert.equal(spring.kind, "java");
  assert.equal(go.kind, "go");
  assert.equal(go.entry, root + "/cmd/api");
  assert.equal(go.args, "--port 8080");
  assert.equal(readIdea(xml, root, "native.xml").length, 2);
});

test("recognizes Vue, React, TypeScript, NestJS, Django and Rust Rocket web entries and deduplicates", () => {
  const vuePkg = {
    name: "my-vue-app",
    dependencies: { vue: "^3.5.0" },
    scripts: { dev: "vite", build: "vite build" },
  };
  const vueMain = discoverFile(
    root,
    path.join(root, "src/main.ts"),
    'import { createApp } from "vue";\nimport App from "./App.vue";\ncreateApp(App).mount("#app");\n',
    undefined,
    undefined,
    {
      packageJson: vuePkg,
      packageJsonFile: path.join(root, "package.json"),
      packageManager: "pnpm",
    },
  );
  assert.equal(vueMain.length, 1);
  assert.equal(vueMain[0].line, 2);
  assert.equal(vueMain[0].config.kind, "npm");
  assert.equal(vueMain[0].config.entry, "dev");
  assert.equal(vueMain[0].config.framework, "vue");
  assert.equal(vueMain[0].config.packageManager, "pnpm");

  const vuePkgEntries = discoverFile(
    root,
    path.join(root, "package.json"),
    JSON.stringify(vuePkg),
    undefined,
    undefined,
    { packageManager: "pnpm" },
  );
  assert.equal(vuePkgEntries.length, 1);
  assert.equal(identity(vueMain[0].config), identity(vuePkgEntries[0].config));

  const reactPkg = {
    name: "my-react-app",
    dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" },
    scripts: { dev: "vite" },
  };
  const reactMain = discoverFile(
    root,
    path.join(root, "src/main.tsx"),
    'import { createRoot } from "react-dom/client";\ncreateRoot(document.getElementById("root")!).render(<App />);\n',
    undefined,
    undefined,
    {
      packageJson: reactPkg,
      packageJsonFile: path.join(root, "package.json"),
      packageManager: "yarn",
    },
  );
  assert.equal(reactMain.length, 1);
  assert.equal(reactMain[0].line, 1);
  assert.equal(reactMain[0].config.framework, "react");
  assert.equal(reactMain[0].config.entry, "dev");

  const tsServer = discoverFile(
    root,
    path.join(root, "src/server.ts"),
    'import express from "express";\nconst app = express();\napp.listen(3000);\n',
  );
  assert.equal(tsServer.length, 1);
  assert.equal(tsServer[0].config.kind, "typescript");
  assert.equal(tsServer[0].config.framework, "express");
  assert.equal(tsServer[0].line, 2);

  const nestPkg = {
    name: "nest-api",
    dependencies: { "@nestjs/core": "^10.0.0" },
    scripts: { "start:dev": "nest start --watch" },
  };
  const nestMain = discoverFile(
    root,
    path.join(root, "src/main.ts"),
    'import { NestFactory } from "@nestjs/core";\nasync function bootstrap() {\n  const app = await NestFactory.create(AppModule);\n}\n',
    undefined,
    undefined,
    {
      packageJson: nestPkg,
      packageJsonFile: path.join(root, "package.json"),
      packageManager: "npm",
    },
  );
  assert.equal(nestMain.length, 1);
  assert.equal(nestMain[0].config.kind, "npm");
  assert.equal(nestMain[0].config.entry, "start:dev");
  assert.equal(nestMain[0].config.framework, "nestjs");

  const django = discoverFile(
    root,
    path.join(root, "backend/manage.py"),
    'import os\nfrom django.core.management import execute_from_command_line\n\nif __name__ == "__main__":\n    execute_from_command_line()\n',
  );
  assert.equal(django.length, 1);
  assert.equal(django[0].line, 3);
  assert.equal(django[0].config.framework, "django");
  assert.equal(django[0].config.args, "runserver");

  const rocket = discoverFile(
    root,
    path.join(root, "src/main.rs"),
    '#[macro_use] extern crate rocket;\n#[launch]\nfn rocket() -> _ { rocket::build() }\n',
    '[package]\nname="rocket-web"\n[dependencies]\nrocket="0.5"',
    path.join(root, "Cargo.toml"),
  );
  assert.equal(rocket.length, 1);
  assert.equal(rocket[0].config.framework, "rocket");
  assert.equal(rocket[0].config.bin, "rocket-web");
});

test("supports TypeScript, pnpm/yarn/bun, Spring activeProfiles, Go vmArgs, and .env parsing", () => {
  const ts = makeConfig(root, "typescript", "src/server.ts", "TS API", {
    args: "--port 4000",
    vmArgs: "--inspect",
  });
  const tsRun = runPlan(ts);
  assert.match(tsRun.executable, /npx/);
  assert.deepEqual(tsRun.args, [
    "tsx",
    "--inspect",
    path.join(root, "src/server.ts"),
    "--port",
    "4000",
  ]);
  const tsDbg = debugPlan(ts);
  assert.equal(tsDbg.type, "pwa-node");
  assert.equal(tsDbg.sourceMaps, true);

  const pnpmVue = makeConfig(root, "npm", "dev", "Vue", {
    packageManager: "pnpm",
    framework: "vue",
    args: "--port 5173",
  });
  const pnpmRun = runPlan(pnpmVue);
  assert.match(pnpmRun.executable, /pnpm/);
  assert.deepEqual(pnpmRun.args, ["run", "dev", "--", "--port", "5173"]);

  const spring = makeConfig(root, "java", "", "Boot", {
    mainClass: "com.example.App",
    vmArgs: "-Xmx1g",
    activeProfiles: "dev,local",
  });
  assert.equal(
    debugPlan(spring).vmArgs,
    "-Xmx1g -Dspring.profiles.active=dev,local",
  );

  const go = makeConfig(root, "go", ".", "GoWeb", {
    vmArgs: "-race",
    args: "--addr :8080",
  });
  assert.deepEqual(runPlan(go).args, ["run", "-race", ".", "--addr", ":8080"]);
  assert.equal(debugPlan(go).buildFlags, "-race");

  const env = parseEnvFile(
    '# comment\nexport PORT=8080\nNAME="Hello\\nWorld"\nSINGLE=\'a b\'\nEMPTY=\n',
  );
  assert.deepEqual(env, {
    PORT: "8080",
    NAME: "Hello\nWorld",
    SINGLE: "a b",
    EMPTY: "",
  });
});

test("reads IDEA RunManager selected, strips file:// Cargo paths, and deletes configs safely", async () => {
  const wsXml = `<project version="4"><component name="RunManager" selected="Application.Second"><configuration name="First" type="Application"><option name="MAIN_CLASS_NAME" value="com.First"/></configuration><configuration name="Second" type="Application"><option name="MAIN_CLASS_NAME" value="com.Second"/></configuration><configuration name="Cargo" type="CargoCommandRunConfiguration"><option name="command" value="run --bin api"/><option name="workingDirectory" value="file://$PROJECT_DIR$/api"/></configuration></component></project>`;
  assert.equal(readIdeaSelectedName(wsXml), "Second");
  const parsed = readIdea(wsXml, root, "workspace.xml");
  assert.equal(parsed[2].cwd, path.join(root, "api"));

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "starttool-del-"));
  try {
    await fs.mkdir(path.join(tmp, ".idea"), { recursive: true });
    await fs.writeFile(
      path.join(tmp, ".idea/workspace.xml"),
      wsXml.replaceAll(root, tmp),
    );
    const store = new ConfigStore([tmp]);
    await store.initialize();
    // Existing .idea should NOT force-create .gitignore
    const hasIgnore = await fs
      .access(path.join(tmp, ".gitignore"))
      .then(() => true)
      .catch(() => false);
    assert.equal(hasIgnore, false);
    assert.equal(store.current()?.name, "Second");

    // Delete one config from workspace.xml -> keeps other configs intact
    await store.remove(store.current()!.id);
    await store.reload();
    assert.equal(store.configs.length, 2);
    assert.equal(
      store.configs.some((c) => c.name === "Second"),
      false,
    );

    // Save a new standalone config and delete it -> removes its XML file
    const added = await store.save(
      makeConfig(tmp, "typescript", "src/index.ts", "TS App"),
    );
    assert.equal(
      (await fs.readdir(path.join(tmp, ".idea/runConfigurations"))).length,
      1,
    );
    await store.remove(added.id);
    assert.equal(
      (await fs.readdir(path.join(tmp, ".idea/runConfigurations"))).length,
      0,
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("keeps separate environment variants and entry clicks reuse the selected variant", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "starttool-variants-"));
  try {
    const store = new ConfigStore([tmp]);
    await store.initialize();
    const entry = makeConfig(tmp, "go", ".", "server");
    const dev = await store.save({ ...entry, name: "Development", configKey: "dev", env: { LOG_LEVEL: "debug" }, args: "--port 8080" });
    const prod = await store.save({ ...entry, name: "Production", configKey: "prod", env: { LOG_LEVEL: "info" }, args: "--port 9090" });
    assert.notEqual(dev.id, prod.id);
    await store.reload();
    assert.equal(store.configs.length, 2);
    assert.equal(store.current()?.configKey, "prod");
    const reused = await store.save(entry);
    assert.equal(reused.id, prod.id);
    assert.deepEqual(reused.env, { LOG_LEVEL: "info" });
    assert.equal(reused.args, "--port 9090");
    await store.select(dev.id);
    assert.equal((await store.save(entry)).id, dev.id);
    const edited = await store.save({ ...store.current()!, name: "Local", args: "--port 8888" }, dev.id);
    await store.reload();
    assert.equal(store.configs.length, 2);
    assert.equal(store.current()?.args, "--port 8888");
    assert.equal(edited.id, dev.id);
    await store.remove(dev.id);
    await store.reload();
    assert.equal(store.configs.length, 1);
    assert.equal(store.current()?.id, prod.id);
    const unrelated = await store.save(makeConfig(tmp, "python", "app.py", "Other"));
    assert.equal(store.current()?.id, unrelated.id);
    assert.equal((await store.save(entry)).id, prod.id);
    assert.equal(store.configs.length, 2);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
