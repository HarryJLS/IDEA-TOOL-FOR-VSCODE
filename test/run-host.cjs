const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { spawn, execFileSync } = require("node:child_process");
(async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "starttool-host-"));
  const fixture = path.join(temp, "workspace");
  await fs.mkdir(fixture);
  // Git Log 冒烟测试需要一个带提交的仓库；禁用钩子与签名，避免受本机全局 Git 配置影响
  const git = (args) =>
    execFileSync(
      "git",
      ["-c", `core.hooksPath=${path.join(temp, "no-hooks")}`, ...args],
      { cwd: fixture, stdio: "ignore" },
    );
  git(["init", "-q"]);
  git([
    "-c", "user.name=smoke",
    "-c", "user.email=smoke@example.test",
    "-c", "commit.gpgsign=false",
    "commit", "-q", "--allow-empty", "-m", "init",
  ]);
  await fs.writeFile(
    path.join(fixture, "package.json"),
    JSON.stringify({ name: "smoke", scripts: { start: "node server.js" } }),
  );
  await fs.writeFile(
    path.join(fixture, "server.js"),
    `const fs = require('node:fs');\nconst path = require('node:path');\nconst token = process.env.TOKEN;\nfs.writeFileSync(path.join(__dirname,'run-result.json'),JSON.stringify({token,execPath:process.execPath,fileOnly:process.env.FILE_ONLY,vmArgs:process.execArgv,args:process.argv.slice(2)}));\nconst server = {listen() {setTimeout(()=>process.exit(0),700);}};\nserver.listen();\n`,
  );
  const executable =
    process.env.STARTTOOL_VSCODE ||
    "/Applications/Visual Studio Code.app/Contents/MacOS/Code";
  const child = spawn(
    executable,
    [
      fixture,
      `--extensionDevelopmentPath=${path.resolve(__dirname, "..")}`,
      `--extensionTestsPath=${path.join(__dirname, "host.cjs")}`,
      `--user-data-dir=${path.join(temp, "user")}`,
      `--extensions-dir=${path.join(temp, "extensions")}`,
      "--disable-workspace-trust",
      "--skip-welcome",
      "--skip-release-notes",
      "--disable-updates",
      "--disable-telemetry",
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
    },
  );
  const log = require("node:fs").createWriteStream(
    "/tmp/starttool-host-last.log",
  );
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => {
      log.write(chunk);
      for (const line of chunk.toString().split("\n"))
        if (
          /STARTTOOL|AssertionError|TypeError|idea-tool-for-vscode|at exports.run/.test(
            line,
          )
        )
          console.log(line);
    });
  const timeout = setTimeout(() => child.kill("SIGTERM"), 90000);
  child.on("error", async (error) => {
    clearTimeout(timeout);
    console.error(error);
    await fs.rm(temp, { recursive: true, force: true });
    process.exitCode = 1;
  });
  child.on("exit", async (code) => {
    clearTimeout(timeout);
    log.end();
    await fs.rm(temp, { recursive: true, force: true });
    process.exitCode = code === 0 ? 0 : 1;
  });
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
