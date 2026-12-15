// Bundle both the Node extension host entry (src/extension.ts) and the two
// browser-side Git JetLog webviews into dist/ so the packaged VSIX ships a
// minimal set of files with zero node_modules overhead.
const fs = require("node:fs");
const esbuild = require("esbuild");

const production = process.argv.includes("--production");
const watch = process.argv.includes("--watch");

const shared = {
  bundle: true,
  minify: production,
  sourcemap: !production,
  logLevel: "info",
  target: "es2022",
};

async function main() {
  if (!watch) {
    fs.rmSync("dist", { recursive: true, force: true });
  }

  const contexts = await Promise.all([
    esbuild.context({
      ...shared,
      entryPoints: ["src/extension.ts"],
      outfile: "dist/extension.js",
      platform: "node",
      format: "cjs",
      external: ["vscode"],
    }),
    esbuild.context({
      ...shared,
      entryPoints: ["src/webview/main.ts"],
      outfile: "dist/webview/main.js",
      platform: "browser",
      format: "iife",
    }),
    esbuild.context({
      ...shared,
      entryPoints: ["src/webview/commitMain.ts"],
      outfile: "dist/webview/commitMain.js",
      platform: "browser",
      format: "iife",
    }),
  ]);

  if (watch) {
    await Promise.all(contexts.map((context) => context.watch()));
    console.log("[esbuild] watching extension and webviews...");
  } else {
    await Promise.all(contexts.map((context) => context.rebuild()));
    await Promise.all(contexts.map((context) => context.dispose()));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
