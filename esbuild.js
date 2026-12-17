// Bundle both the Node extension host entry (src/extension.ts) and the two
// browser-side Git JetLog webviews into dist/ so the packaged VSIX ships a
// minimal set of files with zero node_modules overhead.
const fs = require("node:fs");
const path = require("node:path");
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
  fs.mkdirSync("dist/third-party", { recursive: true });
  for (const [source, name] of [
    ["monaco-editor/LICENSE", "monaco-editor-LICENSE.txt"],
    ["monaco-editor/ThirdPartyNotices.txt", "monaco-editor-ThirdPartyNotices.txt"],
    ["dompurify/LICENSE", "dompurify-LICENSE.txt"],
    ["monaco-editor/node_modules/marked/LICENSE.md", "marked-LICENSE.txt"],
    ["@vscode/diff/LICENSE", "vscode-diff-LICENSE.txt"],
  ]) fs.copyFileSync(path.join("node_modules", source), path.join("dist/third-party", name));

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
      entryPoints: { diffMain: "src/webview/diffMain.ts" },
      outdir: "dist/webview/diff",
      platform: "browser",
      format: "esm",
      splitting: true,
      chunkNames: "chunks/[name]-[hash]",
      assetNames: "assets/[name]-[hash]",
      loader: { ".ttf": "file" },
      plugins: [monacoPaths()],
    }),
    esbuild.context({
      ...shared,
      entryPoints: { diffWorker: "src/webview/diffWorker.ts", editorWorker: "src/webview/editorWorker.ts" },
      outdir: "dist/webview/diff",
      platform: "browser",
      format: "iife",
      plugins: [monacoPaths()],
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

// Monaco 0.58 的 exports 路径改为省略 esm/vs；源码使用显式路径以兼容 node 类型解析。
function monacoPaths() {
  return {
    name: "monaco-paths",
    setup(build) {
      // Monaco 内置 DOMPurify 副本不会随 npm override 更新；打包时使用
      // 显式固定的修复版，避免依赖审计通过但产物仍包含旧代码。
      build.onResolve({ filter: /^\.\/dompurify\/dompurify\.js$/ }, (args) => {
        if (!args.importer.split(path.sep).join("/").endsWith("/vs/base/browser/domSanitize.js")) return;
        return { path: path.join(path.dirname(require.resolve("dompurify")), "purify.es.mjs") };
      });
      build.onResolve({ filter: /^monaco-editor\/esm\// }, (args) => {
        const file = path.resolve("node_modules", args.path);
        return { path: file.endsWith(".js") || file.endsWith(".css") ? file : `${file}.js` };
      });
    },
  };
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
