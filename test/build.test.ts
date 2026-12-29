import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import ts from "typescript";
import {
  buildCustomCommandPlan,
  buildTaskCommand,
  defaultCompileTask,
  defaultSyncTask,
  discoverBuildProjects,
  isWithinDir,
  parseCargoToml,
  parseDotnetProject,
  parseDotnetSolution,
  parseGoMod,
  parseGradleBuild,
  parseMavenPom,
  parsePackageJsonBuild,
  parsePythonBuild,
  shouldSkipBuildPath,
} from "../src/buildModel";
import { ConfigStore } from "../src/store";
import { makeConfig } from "../src/model";

const requireFromSrc = createRequire(path.resolve("src/buildRunner.ts"));

test("parses Maven multi-module POMs, resolves properties, plugins, wrapper, and skipTests", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "starttool-maven-"));
  try {
    const parentPom = `<?xml version="1.0" encoding="UTF-8"?>
<project>
  <groupId>com.example</groupId>
  <artifactId>demo-parent</artifactId>
  <version>1.0.0</version>
  <packaging>pom</packaging>
  <modules><module>api</module></modules>
  <properties><spring.version>3.5.4</spring.version></properties>
  <dependencies>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-web</artifactId>
      <version>\${spring.version}</version>
    </dependency>
    <dependency>
      <groupId>org.junit.jupiter</groupId>
      <artifactId>junit-jupiter</artifactId>
      <scope>test</scope>
    </dependency>
  </dependencies>
  <build>
    <plugins>
      <plugin>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-maven-plugin</artifactId>
      </plugin>
    </plugins>
  </build>
</project>`;
    const childPom = `<project><parent><groupId>com.example</groupId><artifactId>demo-parent</artifactId><version>1.0.0</version></parent><artifactId>demo-api</artifactId></project>`;
    await fs.mkdir(path.join(tmp, "api"), { recursive: true });
    await fs.writeFile(path.join(tmp, "pom.xml"), parentPom);
    await fs.writeFile(path.join(tmp, "api", "pom.xml"), childPom);
    await fs.writeFile(path.join(tmp, process.platform === "win32" ? "mvnw.cmd" : "mvnw"), "#!/bin/sh\n", { mode: 0o755 });

    const projects = await discoverBuildProjects([tmp]);
    assert.equal(projects.length, 2);
    const parent = projects.find((p) => p.name === "demo-parent")!;
    const child = projects.find((p) => p.name === "demo-api")!;
    assert.equal(parent.isRoot, true);
    assert.equal(child.isRoot, false);
    assert.equal(parent.dependencies.length, 2);
    assert.equal(parent.dependencies[0].name, "org.springframework.boot:spring-boot-starter-web");
    assert.equal(parent.dependencies[0].version, "3.5.4");
    assert.equal(parent.dependencies[1].scope, "test");
    assert.equal(parent.plugins[0].label, "spring-boot");
    assert(parent.plugins[0].goals.some((g) => g.label === "spring-boot:run"));

    const pkgTask = parent.lifecycles.find((t) => t.id === "package")!;
    const plan = buildTaskCommand(parent, pkgTask, {
      skipTests: true,
      toolchainPath: path.join(tmp, "jdk21", "bin", "java"),
    });
    assert.match(plan.executable, /mvnw/);
    assert.deepEqual(plan.args, ["package", "-DskipTests"]);
    assert.equal(plan.env.JAVA_HOME, path.join(tmp, "jdk21"));

    const syncPlan = buildTaskCommand(parent, defaultSyncTask(parent)!);
    assert.deepEqual(syncPlan.args, ["dependency:resolve", "-U"]);

    const customPlan = buildCustomCommandPlan(child, "clean install -DskipTests");
    assert.match(customPlan.executable, /mvnw/);
    assert.deepEqual(customPlan.args, ["clean", "install", "-DskipTests"]);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parses Gradle, Go, Rust, npm/TS, and Python build definitions with language-specific plans", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "starttool-builds-"));
  try {
    // Gradle
    const gradleDir = path.join(tmp, "gradle-app");
    await fs.mkdir(gradleDir, { recursive: true });
    const gradleProj = parseGradleBuild(
      `dependencies {\n  implementation("org.slf4j:slf4j-api:2.0.12")\n  testImplementation 'junit:junit:4.13.2'\n}`,
      path.join(gradleDir, "build.gradle.kts"),
      tmp,
    );
    assert.equal(gradleProj.dependencies.length, 2);
    assert.equal(gradleProj.dependencies[0].name, "org.slf4j:slf4j-api");
    const gradleBuild = gradleProj.lifecycles.find((t) => t.id === "build")!;
    assert.deepEqual(buildTaskCommand(gradleProj, gradleBuild, { skipTests: true }).args, ["build", "-x", "test"]);

    // Go (and verify pkg/mod is skipped during discovery)
    const goDir = path.join(tmp, "go-app");
    await fs.mkdir(path.join(goDir, "pkg", "mod", "fake"), { recursive: true });
    const goModText = `module gin-hello-world\n\ngo 1.24.2\n\nrequire (\n\tgithub.com/gin-gonic/gin v1.10.0\n\tgolang.org/x/sys v0.20.0 // indirect\n)\n`;
    await fs.writeFile(path.join(goDir, "go.mod"), goModText);
    await fs.writeFile(path.join(goDir, "pkg", "mod", "fake", "go.mod"), "module should-skip\n");
    const goFound = await discoverBuildProjects([goDir]);
    assert.equal(goFound.length, 1);
    const goProj = parseGoMod(goModText, path.join(goDir, "go.mod"), goDir);
    assert.equal(goProj.name, "gin-hello-world");
    assert.equal(goProj.version, "go 1.24.2");
    assert.equal(goProj.dependencies.length, 2);
    assert.equal(goProj.dependencies[1].scope, "indirect");
    const goPlan = buildTaskCommand(goProj, defaultCompileTask(goProj)!, {
      toolchainPath: path.join(tmp, "go127", "bin", "go"),
    });
    assert.equal(goPlan.executable, path.join(tmp, "go127", "bin", "go"));
    assert.deepEqual(goPlan.args, ["build", "./..."]);
    assert.equal(goPlan.env.GOROOT, path.join(tmp, "go127"));
    assert.equal(goPlan.env.GOTOOLCHAIN, "local");

    // Rust
    const rustDir = path.join(tmp, "rust-app");
    await fs.mkdir(rustDir, { recursive: true });
    const rustProj = parseCargoToml(
      `[package]\nname = "demo_rust"\nversion = "0.1.0"\n[dependencies]\naxum = "0.7"\ntokio = { version = "1.40", features = ["full"] }\n[dev-dependencies]\nreqwest = "0.12"\n`,
      path.join(rustDir, "Cargo.toml"),
      rustDir,
    );
    assert.equal(rustProj.name, "demo_rust");
    assert.equal(rustProj.dependencies.length, 3);
    assert.equal(rustProj.dependencies.find((d) => d.name === "reqwest")?.scope, "dev");
    const rustTc = path.join(tmp, ".rustup", "toolchains", "nightly-aarch64-apple-darwin", "bin", "cargo");
    const rustPlan = buildTaskCommand(rustProj, defaultCompileTask(rustProj)!, { toolchainPath: rustTc });
    assert.equal(rustPlan.executable, rustTc);
    assert.equal(rustPlan.env.RUSTUP_TOOLCHAIN, "nightly-aarch64-apple-darwin");

    // Node / TS with pnpm-lock.yaml and tsconfig.json
    const webDir = path.join(tmp, "web-app");
    await fs.mkdir(webDir, { recursive: true });
    await fs.writeFile(path.join(webDir, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
    await fs.writeFile(path.join(webDir, "tsconfig.json"), "{}\n");
    const npmProj = parsePackageJsonBuild(
      JSON.stringify({
        name: "web-demo",
        scripts: { dev: "vite", typecheck: "tsc --noEmit" },
        dependencies: { vue: "^3.5.0" },
        devDependencies: { typescript: "^5.7.0" },
      }),
      path.join(webDir, "package.json"),
      webDir,
    );
    assert.equal(npmProj.packageManager, "pnpm");
    assert.equal(npmProj.dependencies.length, 2);
    assert.equal(npmProj.dependencies.find((d) => d.name === "typescript")?.scope, "dev");
    assert.equal(defaultSyncTask(npmProj)?.label, "pnpm install");
    assert.equal(defaultCompileTask(npmProj)?.label, "typecheck");

    // Python combining pyproject.toml + requirements.txt
    const pyDir = path.join(tmp, "py-app");
    await fs.mkdir(pyDir, { recursive: true });
    const pyProj = parsePythonBuild(pyDir, pyDir, {
      pyprojectFile: path.join(pyDir, "pyproject.toml"),
      pyprojectText: `[project]\nname = "demo_py"\nversion = "0.2.0"\ndependencies = ["fastapi>=0.115.0", "uvicorn[standard]"]\n`,
      requirementsFile: path.join(pyDir, "requirements.txt"),
      requirementsText: "fastapi>=0.115.0\npytest==8.3.0\n",
    });
    assert.equal(pyProj.name, "demo_py");
    assert.equal(pyProj.dependencies.length, 3);
    const pySync = buildTaskCommand(pyProj, defaultSyncTask(pyProj)!, {
      toolchainPath: path.join(pyDir, ".venv", "bin", "python"),
    });
    assert.equal(pySync.executable, path.join(pyDir, ".venv", "bin", "python"));
    assert.deepEqual(pySync.args, ["-m", "pip", "install", "-r", "requirements.txt"]);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("handles Maven attributes/injection, Gradle Kotlin/empty files, Go comments/tabs, Yarn run, wrapper custom commands, and skip paths", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "starttool-edge-"));
  try {
    // 1. Maven: XML attributes on text nodes, ${revision} resolution, malicious plugin artifactId filtered
    const pom = `<?xml version="1.0" encoding="UTF-8"?>
<project>
  <groupId>com.example</groupId>
  <artifactId xml:space="preserve">safe-app</artifactId>
  <version>\${revision}</version>
  <properties><revision attr="1">2.3.4</revision></properties>
  <build><plugins>
    <plugin><artifactId>bad;id</artifactId></plugin>
    <plugin><artifactId>maven-compiler-plugin</artifactId><version>3.13.0</version></plugin>
  </plugins></build>
</project>`;
    const mavenProj = parseMavenPom(pom, path.join(tmp, "pom.xml"), tmp);
    assert.equal(mavenProj.name, "safe-app");
    assert.equal(mavenProj.version, "2.3.4");
    assert.deepEqual(mavenProj.plugins.map((p) => p.id), ["maven-compiler-plugin"]);

    // 2. Gradle: Kotlin project selects compileKotlin; empty build.gradle with settings.gradle selects assemble
    const ktDir = path.join(tmp, "kt");
    const rootGradleDir = path.join(tmp, "agg");
    await fs.mkdir(ktDir, { recursive: true });
    await fs.mkdir(rootGradleDir, { recursive: true });
    await fs.writeFile(path.join(ktDir, "build.gradle.kts"), 'plugins { kotlin("jvm") version "2.0.0" }\n');
    await fs.writeFile(path.join(rootGradleDir, "settings.gradle.kts"), 'rootProject.name = "agg"\n');
    await fs.writeFile(path.join(rootGradleDir, "build.gradle.kts"), "");
    const foundGradle = await discoverBuildProjects([tmp]);
    const ktProj = foundGradle.find((p) => p.name === "kt")!;
    const aggProj = foundGradle.find((p) => p.name === "agg")!;
    assert.equal(defaultCompileTask(ktProj)?.label, "compileKotlin");
    assert.equal(defaultCompileTask(aggProj)?.label, "assemble");

    // 3. Go: inline comments on require ( / ) and tab-separated single-line require; replace block ignored
    const goText = `module example.com/commented

go 1.24

require\tgithub.com/single/tab v1.0.0

require ( // direct dependencies
\tgithub.com/foo/bar v1.2.3
\tgithub.com/baz/qux v0.4.0 // indirect
) // end require

replace (
\tgithub.com/foo/bar => ../local-bar
)
`;
    const goProj = parseGoMod(goText, path.join(tmp, "go.mod"), tmp);
    assert.deepEqual(
      goProj.dependencies.map((d) => `${d.name}@${d.version}${d.scope ? ":" + d.scope : ""}`),
      ["github.com/single/tab@v1.0.0", "github.com/foo/bar@v1.2.3", "github.com/baz/qux@v0.4.0:indirect"],
    );

    // 4. Yarn uses ["run", scriptName] so `check` does not invoke built-in `yarn check`
    const yarnDir = path.join(tmp, "yarn-web");
    await fs.mkdir(yarnDir, { recursive: true });
    await fs.writeFile(path.join(yarnDir, "yarn.lock"), "");
    const yarnProj = parsePackageJsonBuild(
      JSON.stringify({ name: "yarn-web", scripts: { check: "tsc --noEmit", publish: "echo custom" } }),
      path.join(yarnDir, "package.json"),
      yarnDir,
    );
    assert.deepEqual(defaultCompileTask(yarnProj)?.args, ["run", "check"]);
    assert.deepEqual(yarnProj.plugins[0].goals.find((g) => g.label === "publish")?.args, ["run", "publish"]);

    // 5. buildCustomCommandPlan wrapper path & Windows .exe prefix
    const mvnwPath = path.join(tmp, process.platform === "win32" ? "mvnw.cmd" : "mvnw");
    await fs.writeFile(mvnwPath, "#!/bin/sh\n", { mode: 0o755 });
    const wrappedMaven = parseMavenPom("<project><artifactId>w</artifactId></project>", path.join(tmp, "pom.xml"), tmp);
    assert.equal(buildCustomCommandPlan(wrappedMaven, "mvnw clean package").executable, mvnwPath);
    const goCustom = buildCustomCommandPlan(goProj, "go.exe test -run \"TestA|TestB\"", {
      toolchainPath: path.join(tmp, "go127", "bin", "go"),
    });
    assert.equal(goCustom.executable, path.join(tmp, "go127", "bin", "go"));
    assert.deepEqual(goCustom.args, ["test", "-run", "TestA|TestB"]);

    // 6. shouldSkipBuildPath & isWithinDir
    assert.equal(shouldSkipBuildPath(path.join(tmp, "node_modules", "pkg", "package.json")), true);
    assert.equal(shouldSkipBuildPath(path.join(tmp, "pkg", "mod", "x", "go.mod")), true);
    assert.equal(shouldSkipBuildPath(path.join(tmp, "pkg", "service", "go.mod")), false);
    assert.equal(isWithinDir(path.join(tmp, "a", "b"), tmp), true);
    assert.equal(isWithinDir(path.join(tmp, "..", "outside"), tmp), false);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("BuildRunner uses ProcessExecution, handles fast-exit/cancel races, and prefers module-local toolchain", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "starttool-runner-"));
  try {
    const modA = path.join(tmp, "mod-a");
    const modB = path.join(tmp, "mod-b");
    const pyA = path.join(tmp, "py-a", "bin");
    const pyB = path.join(tmp, "py-b", "bin");
    await fs.mkdir(modA, { recursive: true });
    await fs.mkdir(modB, { recursive: true });
    await fs.mkdir(pyA, { recursive: true });
    await fs.mkdir(pyB, { recursive: true });
    await fs.writeFile(path.join(pyA, "python3"), "#!/bin/sh\necho Python 3.11\n", { mode: 0o755 });
    await fs.writeFile(path.join(pyB, "python3"), "#!/bin/sh\necho Python 3.12\n", { mode: 0o755 });

    const store = new ConfigStore([tmp]);
    store.configs = [
      makeConfig(tmp, "python", "app.py", "ModA", { cwd: "mod-a", toolchainPath: path.join(pyA, "python3") }),
      makeConfig(tmp, "python", "app.py", "ModB", { cwd: "mod-b", toolchainPath: path.join(pyB, "python3") }),
    ];
    store.selected = store.configs[0].id;

    let endTask: (e: any) => void = () => {};
    let endProcess: (e: any) => void = () => {};
    const executedTasks: any[] = [];
    const terminated: any[] = [];
    let fastExit = false;
    let deferredResolve: ((exec: any) => void) | undefined;

    class ProcessExecution {
      kind = "process";
      constructor(public process: string, public args: string[], public options: any) {}
    }
    class ShellExecution {
      kind = "shell";
      constructor(public command: any, public args: any[], public options: any) {}
    }

    const vscode = {
      workspace: {
        isTrusted: true,
        workspaceFolders: [{ uri: { fsPath: tmp } }],
        getConfiguration: () => ({ get: (_: string, fallback: any) => fallback }),
      },
      commands: { executeCommand: async () => {}, getCommands: async () => [] },
      Uri: { file: (f: string) => ({ fsPath: f }) },
      Task: class {
        group: any;
        presentationOptions: any;
        constructor(public def: any, public scope: any, public name: string, public source: string, public execution: any) {}
      },
      TaskGroup: { Build: "build" },
      TaskRevealKind: { Always: 1 },
      TaskPanelKind: { Dedicated: 2 },
      ShellQuoting: { Strong: 2 },
      ProcessExecution,
      ShellExecution,
      tasks: {
        onDidEndTask: (cb: typeof endTask) => { endTask = cb; return { dispose() {} }; },
        onDidEndTaskProcess: (cb: typeof endProcess) => { endProcess = cb; return { dispose() {} }; },
        executeTask: async (task: any) => {
          executedTasks.push(task);
          const exec = { terminate: () => { terminated.push(exec); endTask({ execution: exec }); } };
          if (fastExit) {
            // Simulate process ending BEFORE executeTask promise resolves
            endTask({ execution: exec });
            return exec;
          }
          if (deferredResolve === null) {
            return await new Promise((resolve) => { deferredResolve = resolve; });
          }
          return exec;
        },
      },
    };

    const code = ts.transpileModule(await fs.readFile(path.resolve("src/buildRunner.ts"), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText;
    const exports: any = {};
    vm.runInNewContext(code, {
      exports,
      setTimeout,
      clearTimeout,
      process,
      require: (name: string) => (name === "vscode" ? vscode : requireFromSrc(name)),
    });

    const runner = new exports.BuildRunner(
      { workspaceState: { get: () => false, update: async () => {} } },
      store,
      () => {},
    );

    const projB = parsePythonBuild(tmp, modB, { requirementsFile: path.join(modB, "requirements.txt"), requirementsText: "pytest\n" });
    // 1. Uses ProcessExecution (safe against shell metacharacters in compileall -x) and picks modB's python3
    await runner.compileProject(projB);
    assert.equal(executedTasks[0].execution.kind, "process");
    assert.equal(executedTasks[0].execution.process, path.join(pyB, "python3"));
    assert.equal(runner.runningCount, 1);
    runner.stopAll();
    assert.equal(runner.runningCount, 0);

    // 2. Fast-exit race does not leave runningCount stuck at 1
    fastExit = true;
    await runner.compileProject(projB);
    assert.equal(runner.runningCount, 0);
    fastExit = false;

    // 3. stopAll() during pending executeTask terminates the late execution
    let enteredExecuteTask!: () => void;
    const executeTaskEntered = new Promise<void>((resolve) => { enteredExecuteTask = resolve; });
    deferredResolve = null as any;
    const origExec = vscode.tasks.executeTask;
    vscode.tasks.executeTask = async (task: any) => {
      executedTasks.push(task);
      return await new Promise((resolve) => {
        deferredResolve = resolve;
        enteredExecuteTask();
      });
    };
    const pending = runner.compileProject(projB);
    await executeTaskEntered;
    assert.equal(runner.runningCount, 1);
    runner.stopAll();
    const lateExec = { terminate: () => { terminated.push(lateExec); } };
    deferredResolve!(lateExec);
    await pending;
    vscode.tasks.executeTask = origExec;
    assert(terminated.includes(lateExec));
    assert.equal(runner.runningCount, 0);
    runner.dispose();
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("BuildView deduplicates concurrent ensureLoaded, validates openFile by projectId, and disposes listeners cleanly", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "starttool-view-"));
  try {
    await fs.writeFile(path.join(tmp, "go.mod"), "module example.com/viewtest\n\ngo 1.24\n");
    let receive: (m: any) => Promise<void> = async () => {};
    let disposeCb: () => void = () => {};
    let disposedCount = 0;
    const opened: string[] = [];
    const posted: any[] = [];

    const makeView = () => ({
      visible: true,
      webview: {
        html: "",
        options: {},
        asWebviewUri: (u: string) => u,
        postMessage: (m: any) => { posted.push(m); return Promise.resolve(true); },
        onDidReceiveMessage: (cb: typeof receive) => { receive = cb; return { dispose() { disposedCount++; } }; },
      },
      onDidChangeVisibility: () => ({ dispose() { disposedCount++; } }),
      onDidDispose: (cb: () => void) => { disposeCb = cb; return { dispose() { disposedCount++; } }; },
    });

    const vscode = { Uri: { joinPath: (...parts: string[]) => parts.join("/") } };
    const code = ts.transpileModule(await fs.readFile(path.resolve("src/buildView.ts"), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText;
    const exports: any = {};
    vm.runInNewContext(code, {
      exports,
      require: (name: string) => (name === "vscode" ? vscode : requireFromSrc(name)),
    });

    const viewProvider = new exports.BuildView(
      { extensionUri: "ext", subscriptions: [] },
      [tmp],
      () => false,
      () => 0,
      {
        runTask: async () => {},
        compileProject: async () => {},
        syncProject: async () => {},
        compileAll: async () => {},
        syncAll: async () => {},
        runCustom: async () => {},
        toggleSkipTests: async () => {},
        stopAll: () => {},
        openFile: async (projectId: string) => { opened.push(projectId); },
      },
    );

    // Concurrent ensureLoaded calls share the pending scan and never return []
    const [a, b] = await Promise.all([viewProvider.ensureLoaded(), viewProvider.ensureLoaded()]);
    assert.equal(a.length, 1);
    assert.equal(b.length, 1);

    // Re-resolving view disposes prior listeners; non-object messages are ignored; openFile uses projectId
    viewProvider.resolveWebviewView(makeView() as any);
    viewProvider.resolveWebviewView(makeView() as any);
    assert.equal(disposedCount, 3);
    await receive(null);
    await receive("bad");
    await receive({ type: "openFile", file: "/etc/passwd" });
    assert.equal(opened.length, 0);
    await receive({ type: "openFile", projectId: a[0].id });
    assert.deepEqual(opened, [a[0].id]);
    disposeCb();
    assert.equal(disposedCount, 6);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parses .NET solutions and projects, builds dotnet tasks and dependency groups", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "starttool-dotnet-"));
  try {
    const csproj = `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net8.0</TargetFramework>
    <AssemblyName>Demo.App</AssemblyName>
    <Version>2.1.0</Version>
  </PropertyGroup>
  <ItemGroup>
    <PackageReference Include="Newtonsoft.Json" Version="13.0.3" />
    <PackageReference Include="Serilog">
      <Version>3.1.1</Version>
    </PackageReference>
    <ProjectReference Include="..\\Lib\\Lib.csproj" />
  </ItemGroup>
</Project>`;
    const sln = [
      "Microsoft Visual Studio Solution File, Format Version 12.00",
      'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Demo.App", "src\\Demo.App\\Demo.App.csproj", "{11111111-1111-1111-1111-111111111111}"',
      "EndProject",
    ].join("\r\n");
    await fs.mkdir(path.join(tmp, "src", "Demo.App"), { recursive: true });
    await fs.mkdir(path.join(tmp, "obj"), { recursive: true });
    await fs.writeFile(path.join(tmp, "Demo.sln"), sln);
    await fs.writeFile(path.join(tmp, "src", "Demo.App", "Demo.App.csproj"), csproj);
    // 构建产物目录中的伪造项目文件不应被识别
    await fs.writeFile(
      path.join(tmp, "obj", "Fake.csproj"),
      '<Project><PropertyGroup><AssemblyName>Fake</AssemblyName></PropertyGroup></Project>',
    );

    const proj = parseDotnetProject(csproj, path.join(tmp, "src", "Demo.App", "Demo.App.csproj"), tmp);
    assert.equal(proj.kind, "dotnet");
    assert.equal(proj.name, "Demo.App");
    assert.equal(proj.version, "2.1.0");
    assert.equal(proj.dependencies.length, 3);
    const nuget = proj.dependencies.filter((d) => d.scope === "nuget");
    assert.equal(nuget.length, 2);
    assert.equal(nuget.find((d) => d.name === "Newtonsoft.Json")?.version, "13.0.3");
    assert.equal(nuget.find((d) => d.name === "Serilog")?.version, "3.1.1");
    assert.equal(proj.dependencies.find((d) => d.scope === "project")?.name, "../Lib/Lib.csproj");
    for (const id of ["restore", "compile", "test", "publish", "clean"]) {
      assert.ok(proj.lifecycles.some((t) => t.id === id), `missing dotnet task ${id}`);
    }
    assert.equal(defaultCompileTask(proj)?.id, "compile");
    assert.equal(defaultSyncTask(proj)?.id, "restore");

    const plan = buildTaskCommand(proj, defaultCompileTask(proj)!);
    assert.equal(path.basename(plan.executable).toLowerCase(), process.platform === "win32" ? "dotnet.exe" : "dotnet");
    assert.deepEqual(plan.args, ["build", "Demo.App.csproj"]);
    assert.equal(plan.cwd, path.join(tmp, "src", "Demo.App"));

    const custom = buildCustomCommandPlan(proj, "test --no-restore");
    assert.equal(path.basename(custom.executable).toLowerCase(), process.platform === "win32" ? "dotnet.exe" : "dotnet");
    assert.deepEqual(custom.args, ["test", "--no-restore"]);
    const customExplicit = buildCustomCommandPlan(proj, "dotnet publish -c Release");
    assert.deepEqual(customExplicit.args, ["publish", "-c", "Release"]);

    const solution = parseDotnetSolution(sln, path.join(tmp, "Demo.sln"), tmp);
    assert.equal(solution.kind, "dotnet");
    assert.equal(solution.name, "Demo");
    assert.equal(solution.isRoot, true);
    assert.equal(solution.dependencies[0].name, "Demo.App");
    assert.equal(solution.dependencies[0].scope, "project");

    const found = await discoverBuildProjects([tmp]);
    const kinds = found.map((p) => p.kind);
    assert.ok(kinds.includes("dotnet"));
    assert.ok(found.some((p) => p.file.endsWith("Demo.sln")));
    assert.ok(found.some((p) => p.name === "Demo.App"));
    assert.ok(!found.some((p) => p.name === "Fake"), "obj directory should be skipped");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("every contributed command in package.json is registered in extension source", async () => {
  const pkg = JSON.parse(await fs.readFile(path.resolve("package.json"), "utf8"));
  const srcFiles = [
    "src/extension.ts",
    "src/routeSearchCommand.ts",
    "src/routeCodeLens.ts",
    "src/codeNavController.ts",
    "src/starttoolExtension.ts",
    "src/gitJetLogExtension.ts",
    "src/provider/gitBlameProvider.ts",
    "src/debugger.ts",
    "src/debugPanel.ts",
  ];
  const combined = (await Promise.all(srcFiles.map((f) => fs.readFile(path.resolve(f), "utf8")))).join("\n");
  for (const cmd of pkg.contributes.commands) {
    assert(
      combined.includes(`"${cmd.command}"`) || combined.includes(`'${cmd.command}'`),
      `Contributed command ${cmd.command} is not registered in source`,
    );
  }
});
