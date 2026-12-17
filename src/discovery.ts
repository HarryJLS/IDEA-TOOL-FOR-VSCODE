import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { Entry, makeConfig, PackageManager } from "./model";

export interface DiscoveryContext {
  packageJson?: any;
  packageJsonFile?: string;
  packageManager?: PackageManager;
}

const WEB_SCRIPT_PRIORITY = ["dev", "serve", "start:dev", "start", "preview"];

const WEB_SCRIPT_CMD_RE =
  /\b(vite(?!\s+build\b)|next\s+(?:dev|start)|nuxt\s+dev|vue-cli-service\s+serve|react-scripts\s+start|remix\s+dev|astro\s+dev|webpack.*serve|nest\s+start|tsx\b|ts-node\b|nodemon\b|node\s+.*(?:server|app|index|main))\b/;

export function detectJsFramework(pkg: any): string | undefined {
  if (!pkg || typeof pkg !== "object") return undefined;
  const deps = {
    ...(pkg.dependencies || {}),
    ...(pkg.devDependencies || {}),
  };
  if (deps.nuxt || deps.nuxt3) return "nuxt";
  if (deps.vue || deps["@vue/cli-service"] || deps.vitepress) return "vue";
  if (deps.next) return "nextjs";
  if (
    deps.react ||
    deps["react-dom"] ||
    deps["react-scripts"] ||
    deps["@remix-run/react"] ||
    deps.gatsby
  )
    return "react";
  if (deps["@nestjs/core"]) return "nestjs";
  if (deps.vite) return "vite";
  if (deps.typescript) return "typescript";
  return undefined;
}

export function pickWebDevScript(pkg: any): string | undefined {
  const scripts: Record<string, unknown> = pkg?.scripts || {};
  for (const name of WEB_SCRIPT_PRIORITY) {
    if (typeof scripts[name] === "string") return name;
  }
  for (const [name, cmd] of Object.entries(scripts)) {
    if (typeof cmd === "string" && WEB_SCRIPT_CMD_RE.test(cmd)) return name;
  }
  return undefined;
}

function detectRustFramework(text: string, manifest?: string): string | undefined {
  const has = (re: RegExp) => re.test(text) || (manifest ? re.test(manifest) : false);
  if (has(/\baxum\b/)) return "axum";
  if (has(/\bactix[-_]web\b/)) return "actix";
  if (has(/\brocket\b/)) return "rocket";
  if (has(/\bwarp\b/)) return "warp";
  if (has(/\bpoem\b/)) return "poem";
  if (has(/\bsalvo\b/)) return "salvo";
  return undefined;
}

function lineAtOffset(text: string, index: number): number {
  let lines = 0;
  let pos = text.indexOf("\n");
  while (pos !== -1 && pos < index) {
    lines++;
    pos = text.indexOf("\n", pos + 1);
  }
  return lines;
}

function detectGoFramework(text: string): string | undefined {
  if (/gin-gonic\/gin/.test(text)) return "gin";
  if (/labstack\/echo/.test(text)) return "echo";
  if (/gofiber\/fiber/.test(text)) return "fiber";
  if (/go-chi\/chi/.test(text)) return "chi";
  if (/\bhttp\.ListenAndServe\b/.test(text)) return "net/http";
  return undefined;
}

function detectTsNodeFramework(text: string): string | undefined {
  if (/\bNestFactory\b/.test(text)) return "nestjs";
  if (/\bfastify\b/i.test(text)) return "fastify";
  if (/\bhono\b/i.test(text)) return "hono";
  if (/\bexpress\b/i.test(text)) return "express";
  if (/\bkoa\b/i.test(text)) return "koa";
  return undefined;
}

export function discoverFile(
  root: string,
  file: string,
  text: string,
  manifest?: string,
  manifestFile?: string,
  ctx?: DiscoveryContext,
): Entry[] {
  const rel = path.relative(root, file);
  const ext = path.extname(file);
  const baseName = path.basename(file);
  const entries: Entry[] = [];

  const add = (
    kind: Parameters<typeof makeConfig>[1],
    name: string,
    index: number,
    extra: Parameters<typeof makeConfig>[4] = {},
    entry = rel,
  ) => {
    entries.push({
      file,
      line: lineAtOffset(text, index),
      config: makeConfig(root, kind, entry, name, extra),
    });
  };

  // --- Rust ---
  if (ext === ".rs") {
    const main =
      /\b(?:async\s+)?fn\s+main\s*\(/.exec(text) ||
      /#\[(?:rocket::)?launch\]\s*(?:pub\s+)?(?:async\s+)?fn\s+\w+\s*\(/.exec(
        text,
      );
    if (main && manifest && manifestFile) {
      try {
        const toml = parseToml(manifest) as any;
        const base = path.dirname(manifestFile);
        const relative = path.relative(base, file).replaceAll("\\", "/");
        const bins: any[] = toml.bin || [];
        const explicit = bins.find((b) => b.path === relative);
        const autoBin =
          /^src\/bin\/([^/]+)\.rs$/.exec(relative)?.[1] ||
          /^src\/bin\/([^/]+)\/main\.rs$/.exec(relative)?.[1];
        if (explicit || relative === "src/main.rs" || autoBin) {
          const bin = explicit?.name || autoBin || toml.package?.name;
          add("rust", bin || path.basename(base), main.index, {
            cwd: path.relative(root, base) || ".",
            package: toml.package?.name,
            bin,
            framework: detectRustFramework(text, manifest),
          });
        }
      } catch {
        /* Invalid or currently edited TOML. */
      }
    }
  }

  // --- Java / Spring Boot ---
  if (ext === ".java") {
    const main =
      /\b(?:public\s+static|static\s+public)\s+(?:final\s+)?void\s+main\s*\(/.exec(
        text,
      ) || /^[ \t]*(?:public\s+)?(?:static\s+)?void\s+main\s*\(\s*\)/m.exec(text);
    const spring = /@SpringBootApplication\b/.exec(text);
    if (main) {
      const cls =
        /\b(?:public\s+)?class\s+(\w+)/.exec(text)?.[1] ||
        path.basename(file, ".java");
      const pkg = /^\s*package\s+([\w.]+)\s*;/m.exec(text)?.[1];
      add("java", cls, main.index, {
        mainClass: [pkg, cls].filter(Boolean).join("."),
        framework: spring ? "spring-boot" : undefined,
        ideaType: spring
          ? "SpringBootApplicationConfigurationType"
          : "Application",
      });
    }
  }

  // --- Python (Django / FastAPI / Flask / Main) ---
  if (ext === ".py") {
    const djangoManage =
      baseName === "manage.py" &&
      /\b(?:execute_from_command_line|DJANGO_SETTINGS_MODULE)\b/.test(text);
    const main = /^[ \t]*if\s+__name__\s*==\s*['"]__main__['"]\s*:/m.exec(text);
    const server =
      /^(?:\w+\s*=\s*(?:FastAPI|Flask|Starlette|Sanic)\s*\(|[ \t]*(?:uvicorn\.run|app\.run|web\.run_app)\s*\()/m.exec(
        text,
      );
    if (djangoManage) {
      const idx =
        main?.index ??
        /\bdef\s+main\s*\(/.exec(text)?.index ??
        0;
      add("python", `${path.basename(path.dirname(file))}: runserver`, idx, {
        framework: "django",
        args: "runserver",
        cwd: path.relative(root, path.dirname(file)) || ".",
      });
    } else if (main) {
      const framework = /\bFastAPI\s*\(/.test(text)
        ? "fastapi"
        : /\bFlask\s*\(/.test(text)
          ? "flask"
          : undefined;
      add("python", baseName, main.index, { framework });
    } else if (server) {
      const fastapiApp = /^(\w+)\s*=\s*(?:FastAPI|Starlette)\s*\(/m.exec(text);
      if (fastapiApp) {
        add("python", `${baseName} (uvicorn)`, server.index, {
          pythonModule: "uvicorn",
          framework: "fastapi",
          args: `${path.basename(file, ".py")}:${fastapiApp[1]} --reload`,
          cwd: path.relative(root, path.dirname(file)) || ".",
        });
      } else if (/(?:uvicorn\.run|app\.run|web\.run_app)\s*\(/.test(text)) {
        add("python", baseName, server.index);
      } else if (/\bFlask\s*\(/.test(text)) {
        add("python", `${baseName} (Flask)`, server.index, {
          pythonModule: "flask",
          framework: "flask",
          args: `--app ${path.basename(file, ".py")} run`,
          cwd: path.relative(root, path.dirname(file)) || ".",
        });
      }
    }
  }

  // --- Go ---
  if (ext === ".go" && /^\s*package\s+main\b/m.test(text)) {
    const main = /\bfunc\s+main\s*\(/.exec(text);
    if (main) {
      add(
        "go",
        path.basename(path.dirname(file)),
        main.index,
        {
          cwd: path.relative(root, path.dirname(file)) || ".",
          goKind: "DIRECTORY",
          framework: detectGoFramework(text),
        },
        ".",
      );
    }
  }

  // --- package.json (Vue / React / TypeScript / Node npm scripts) ---
  if (baseName === "package.json") {
    try {
      const pkg = JSON.parse(text);
      const framework = detectJsFramework(pkg);
      const pkgCwd = path.relative(root, path.dirname(file)) || ".";
      for (const [script, command] of Object.entries(pkg.scripts || {})) {
        if (
          ["start", "dev", "serve", "preview", "start:dev", "start:debug"].includes(
            script,
          ) ||
          WEB_SCRIPT_CMD_RE.test(String(command))
        ) {
          const index = text.indexOf(`"${script}"`);
          add(
            "npm",
            `${pkg.name || path.basename(path.dirname(file))}: ${script}`,
            Math.max(0, index),
            {
              cwd: pkgCwd,
              framework,
              packageManager: ctx?.packageManager,
            },
            script,
          );
        }
      }
    } catch {
      /* Incomplete JSON. */
    }
  }

  // --- Vue / React / TypeScript / Node.js source files ---
  if (/\.[cm]?[jt]sx?$/.test(file) && !/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(baseName)) {
    const isTs = /\.[cm]?tsx?$/.test(file);
    const pkg = ctx?.packageJson;
    const pkgDir = ctx?.packageJsonFile
      ? path.relative(root, path.dirname(ctx.packageJsonFile)) || "."
      : ".";
    const pkgFramework = detectJsFramework(pkg);
    const devScript = pickWebDevScript(pkg);

    const addPkgScriptEntry = (index: number, frameworkOverride?: string) => {
      if (!pkg || !devScript) return false;
      const pkgName =
        pkg.name ||
        (ctx?.packageJsonFile
          ? path.basename(path.dirname(ctx.packageJsonFile))
          : path.basename(root));
      add(
        "npm",
        `${pkgName}: ${devScript}`,
        index,
        {
          cwd: pkgDir,
          framework: frameworkOverride || pkgFramework,
          packageManager: ctx?.packageManager,
        },
        devScript,
      );
      return true;
    };

    // 1. Framework config files: vite.config.*, nuxt.config.*, vue.config.*, next.config.*
    if (
      /^(?:vite|nuxt|vue|next)\.config\.[cm]?[jt]s$/.test(baseName) &&
      devScript
    ) {
      const exportMatch =
        /\b(?:defineConfig|defineNuxtConfig)\s*\(/.exec(text) ||
        /\bexport\s+default\b/.exec(text) ||
        /\bmodule\.exports\b/.exec(text);
      if (exportMatch) {
        const fw = baseName.startsWith("nuxt.")
          ? "nuxt"
          : baseName.startsWith("vue.")
            ? "vue"
            : baseName.startsWith("next.")
              ? "nextjs"
              : pkgFramework || "vite";
        addPkgScriptEntry(exportMatch.index, fw);
        return entries;
      }
    }

    // 2. Vue entry: createApp(...) / new Vue(...)
    const vueEntry =
      /\bcreateApp\s*\(/.exec(text) || /\bnew\s+Vue\s*\(/.exec(text);
    if (
      vueEntry &&
      (/(?:from\s+['"]vue['"]|require\(\s*['"]vue['"]\s*\))/.test(text) ||
        pkgFramework === "vue" ||
        pkgFramework === "nuxt")
    ) {
      if (addPkgScriptEntry(vueEntry.index, pkgFramework || "vue")) {
        return entries;
      }
    }

    // 3. React entry: createRoot(...) / hydrateRoot(...) / ReactDOM.render(...)
    const reactEntry =
      /\b(?:createRoot|hydrateRoot)\s*\(/.exec(text) ||
      /\bReactDOM\.render\s*\(/.exec(text);
    if (
      reactEntry &&
      (/(?:from\s+['"]react(?:-dom(?:\/client)?)?['"]|require\(\s*['"]react(?:-dom)?['"]\s*\))/.test(
        text,
      ) ||
        pkgFramework === "react" ||
        pkgFramework === "nextjs")
    ) {
      if (addPkgScriptEntry(reactEntry.index, pkgFramework || "react")) {
        return entries;
      }
    }

    // 4. NestJS entry: NestFactory.create(...)
    const nestEntry = /\bNestFactory\.create(?:Microservice)?\s*\(/.exec(text);
    if (nestEntry) {
      const nestScript =
        pkg?.scripts?.["start:dev"]
          ? "start:dev"
          : pkg?.scripts?.dev
            ? "dev"
            : pkg?.scripts?.start
              ? "start"
              : undefined;
      if (pkg && nestScript) {
        const pkgName =
          pkg.name ||
          (ctx?.packageJsonFile
            ? path.basename(path.dirname(ctx.packageJsonFile))
            : path.basename(root));
        add(
          "npm",
          `${pkgName}: ${nestScript}`,
          nestEntry.index,
          {
            cwd: pkgDir,
            framework: "nestjs",
            packageManager: ctx?.packageManager,
          },
          nestScript,
        );
      } else {
        add(isTs ? "typescript" : "node", baseName, nestEntry.index, {
          framework: "nestjs",
        });
      }
      return entries;
    }

    // 5. Generic Node.js / TypeScript backend web server entries
    const server =
      /\b(?:app|server|http|https|fastify)\.(?:listen|createServer)\s*\(/.exec(
        text,
      ) ||
      /\b(?:Bun|Deno)\.serve\s*\(/.exec(text) ||
      /\bserve\s*\(\s*\{[\s\S]{0,120}\bfetch\b/.exec(text);
    if (server) {
      add(isTs ? "typescript" : "node", baseName, server.index, {
        framework:
          detectTsNodeFramework(text) || (isTs ? "typescript" : undefined),
      });
    }
  }

  return entries;
}
