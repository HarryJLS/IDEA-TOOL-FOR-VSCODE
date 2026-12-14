// Build the two browser-side Git JetLog webviews.
// The extension host code is compiled by tsc into dist/; these bundles also
// land in dist/webview so the packaged extension only needs one output root.
const esbuild = require("esbuild");

const production = process.argv.includes("--production");
const watch = process.argv.includes("--watch");

const shared = {
  bundle: true,
  minify: production,
  sourcemap: !production,
  logLevel: "info",
  target: "es2022",
  platform: "browser",
  format: "iife",
};

async function main() {
  const contexts = await Promise.all([
    esbuild.context({
      ...shared,
      entryPoints: ["src/webview/main.ts"],
      outfile: "dist/webview/main.js",
    }),
    esbuild.context({
      ...shared,
      entryPoints: ["src/webview/commitMain.ts"],
      outfile: "dist/webview/commitMain.js",
    }),
  ]);

  if (watch) {
    await Promise.all(contexts.map((context) => context.watch()));
    console.log("[esbuild] watching webviews...");
  } else {
    await Promise.all(contexts.map((context) => context.rebuild()));
    await Promise.all(contexts.map((context) => context.dispose()));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
