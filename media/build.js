const vscode = acquireVsCodeApi();
const $ = (id) => document.getElementById(id);

const ICONS = {
  gear: '<svg viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="2.2" stroke="currentColor" stroke-width="1.3"/><path d="M8 2.2v1.4M8 12.4v1.4M2.2 8h1.4M12.4 8h1.4M3.9 3.9l1 1M11.1 11.1l1 1M12.1 3.9l-1 1M4.9 11.1l-1 1" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>',
  folder: '<svg viewBox="0 0 16 16" fill="none"><path d="M2 4.2A1.2 1.2 0 0 1 3.2 3h3l1.3 1.4h5.3A1.2 1.2 0 0 1 14 5.6v6.2a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.8V4.2Z" stroke="currentColor" stroke-width="1.2"/></svg>',
  plug: '<svg viewBox="0 0 16 16" fill="none"><path d="M6 2.5v3M10 2.5v3M4.5 5.5h7v2.3a3.5 3.5 0 0 1-7 0V5.5ZM8 11.3v2.4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>',
  lib: '<svg viewBox="0 0 16 16" fill="none"><rect x="2.5" y="3" width="3" height="10" rx="0.6" stroke="currentColor" stroke-width="1.2"/><rect x="6.5" y="3" width="3" height="10" rx="0.6" stroke="currentColor" stroke-width="1.2"/><path d="m10.8 3.4 2.7 9.4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>',
  hammer: '<svg viewBox="0 0 16 16" fill="none"><path d="M9.8 2.4a1 1 0 0 0-1.42 0L6.3 4.48a1 1 0 0 0 0 1.42l.65.65-4.35 4.35a1.15 1.15 0 1 0 1.62 1.62l4.35-4.35.65.65a1 1 0 0 0 1.42 0l2.08-2.08a1 1 0 0 0 0-1.42l-.75-.75.85-.85a.65.65 0 0 0 0-.92l-.6-.6a.65.65 0 0 0-.92 0l-.85.85-.67-.65Z" fill="currentColor"/></svg>',
  sync: '<svg viewBox="0 0 16 16" fill="none"><path d="M8 2.5v7.5m0 0-2.8-2.8M8 10l2.8-2.8M2.5 12.8h11" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  file: '<svg viewBox="0 0 16 16" fill="none"><path d="M4 2.5h5.2L12.5 5.8v7.7a.8.8 0 0 1-.8.8H4a.8.8 0 0 1-.8-.8V3.3a.8.8 0 0 1 .8-.8Z" stroke="currentColor" stroke-width="1.2"/><path d="M9 2.5v3.5h3.5" stroke="currentColor" stroke-width="1.2"/></svg>',
  play: '<svg viewBox="0 0 16 16" fill="none"><path d="M12.6 7.2c.6.35.6 1.25 0 1.6L5.2 13.1c-.6.35-1.4-.08-1.4-.8V3.7c0-.72.8-1.15 1.4-.8l7.4 4.3Z" fill="#59A869"/></svg>',
  pkg: '<svg viewBox="0 0 16 16" fill="none"><path d="M8 2 13.5 5v6L8 14 2.5 11V5L8 2Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M2.5 5 8 8l5.5-3M8 8v6" stroke="currentColor" stroke-width="1.2"/></svg>',
};

const KIND_LABELS = {
  maven: "Maven",
  gradle: "Gradle",
  go: "Go",
  rust: "Cargo",
  npm: "前端 / npm",
  python: "Python",
  dotnet: ".NET",
};

let state = {
  loading: true,
  projects: [],
  skipTests: false,
  runningCount: 0,
};
let activeLang = "all";
const expanded = new Set();
let initializedExpand = false;

function setError(msg) {
  const el = $("error");
  if (msg) {
    el.textContent = msg;
    el.classList.remove("hidden");
  } else {
    el.textContent = "";
    el.classList.add("hidden");
  }
}

function makeMark(project) {
  const span = document.createElement("span");
  if (project.kind === "maven") {
    span.className = "lang-mark lm-maven";
    span.textContent = "m";
  } else if (project.kind === "gradle") {
    span.className = "lang-mark lm-gradle";
    span.textContent = "G";
  } else if (project.kind === "go") {
    span.className = "lang-mark lm-go";
    span.textContent = "Go";
  } else if (project.kind === "rust") {
    span.className = "lang-mark lm-rust";
    span.textContent = "Rs";
  } else if (project.kind === "npm") {
    const pm = project.packageManager || "npm";
    span.className = `lang-mark lm-${pm}`;
    span.textContent = pm;
  } else if (project.kind === "dotnet") {
    span.className = "lang-mark lm-dotnet";
    span.textContent = "C#";
  } else {
    span.className = "lang-mark lm-python";
    span.textContent = "Py";
  }
  return span;
}

function miniBtn(iconHtml, title, cls, onClick) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "mini-btn" + (cls ? " " + cls : "");
  btn.title = title;
  btn.innerHTML = iconHtml;
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    setError("");
    onClick();
  });
  return btn;
}

function pillBtn(label, title, cls, onClick) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "pill-btn" + (cls ? " " + cls : "");
  btn.textContent = label;
  btn.title = title;
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    setError("");
    onClick();
  });
  return btn;
}

function toggleKey(key) {
  if (expanded.has(key)) expanded.delete(key);
  else expanded.add(key);
  render();
}

function makeGroupRow(key, iconHtml, label, countText, forceOpen = false) {
  const open = expanded.has(key) || forceOpen;
  const row = document.createElement("div");
  row.className = "group-row";
  const chev = document.createElement("span");
  chev.className = "chev";
  chev.textContent = open ? "▾" : "▸";
  const icon = document.createElement("span");
  icon.className = "group-icon";
  icon.innerHTML = iconHtml;
  const text = document.createElement("span");
  text.textContent = label;
  row.append(chev, icon, text);
  if (countText != null) {
    const cnt = document.createElement("span");
    cnt.className = "group-count";
    cnt.textContent = countText;
    row.append(cnt);
  }
  row.addEventListener("click", () => toggleKey(key));
  return { row, open };
}

function makeTaskRow(project, task, depth = 2) {
  const row = document.createElement("div");
  row.className = "leaf-row" + (depth === 3 ? " depth-3" : "");
  const skipActive = state.skipTests && Array.isArray(task.skipTestsArgs) && task.skipTestsArgs.length > 0;
  const fullCmd = `${task.command} ${[...task.args, ...(skipActive ? task.skipTestsArgs : [])].join(" ")}`;
  row.title = `点击执行: ${fullCmd}`;

  const icon = document.createElement("span");
  icon.className = `leaf-icon ${task.role}`;
  icon.innerHTML = task.role === "sync" ? ICONS.sync : task.role === "compile" ? ICONS.hammer : ICONS.gear;

  const label = document.createElement("span");
  label.className = "leaf-label";
  label.textContent = task.label;

  row.append(icon, label);

  if (task.description && project.kind !== "maven") {
    const desc = document.createElement("span");
    desc.className = "leaf-desc";
    desc.textContent = task.description;
    row.append(desc);
  }
  if (skipActive) {
    const tag = document.createElement("span");
    tag.className = "skip-tag";
    tag.textContent = "跳过测试";
    row.append(tag);
  }

  const runBtn = miniBtn(ICONS.play, `执行 ${task.label}`, "leaf-run", () => {
    vscode.postMessage({ type: "runTask", projectId: project.id, taskId: task.id });
  });
  row.append(runBtn);

  row.addEventListener("click", () => {
    setError("");
    vscode.postMessage({ type: "runTask", projectId: project.id, taskId: task.id });
  });
  return row;
}

function makeDepRow(dep) {
  const row = document.createElement("div");
  row.className = "dep-row";
  row.title = `${dep.name}${dep.version ? " " + dep.version : ""}${dep.scope ? " [" + dep.scope + "]" : ""}`;
  const icon = document.createElement("span");
  icon.className = "leaf-icon";
  icon.innerHTML = ICONS.pkg;
  const name = document.createElement("span");
  name.className = "dep-name";
  name.textContent = dep.name;
  row.append(icon, name);
  if (dep.version) {
    const ver = document.createElement("span");
    ver.className = "dep-ver";
    ver.textContent = dep.version;
    row.append(ver);
  }
  if (dep.scope && dep.scope !== "indirect") {
    const sc = document.createElement("span");
    sc.className = "scope-tag";
    sc.textContent = dep.scope;
    row.append(sc);
  }
  return row;
}

function renderDependenciesGroup(container, project, deps, groupLabel, forceOpen = false) {
  const depKey = `${project.id}:deps`;
  const { row, open } = makeGroupRow(depKey, ICONS.lib, groupLabel, String(deps.length), forceOpen);
  container.append(row);
  if (!open) return;

  if (!deps.length) {
    const empty = document.createElement("div");
    empty.className = "dep-row";
    empty.style.color = "var(--vscode-descriptionForeground)";
    empty.textContent = "暂无声明依赖";
    container.append(empty);
    return;
  }

  // Language-specific dependency grouping
  if (project.kind === "go") {
    const direct = deps.filter((d) => d.scope !== "indirect");
    const indirect = deps.filter((d) => d.scope === "indirect");
    if (direct.length) {
      const h = document.createElement("div");
      h.className = "sub-header";
      h.textContent = `直接依赖 (${direct.length})`;
      container.append(h);
      for (const d of direct) container.append(makeDepRow(d));
    }
    if (indirect.length) {
      const h = document.createElement("div");
      h.className = "sub-header";
      h.textContent = `间接依赖 indirect (${indirect.length})`;
      container.append(h);
      for (const d of indirect) container.append(makeDepRow(d));
    }
    return;
  }

  if (project.kind === "rust") {
    const groups = [
      ["[dependencies]", deps.filter((d) => !d.scope)],
      ["[dev-dependencies]", deps.filter((d) => d.scope === "dev")],
      ["[build-dependencies]", deps.filter((d) => d.scope === "build")],
      ["[workspace.dependencies]", deps.filter((d) => d.scope === "workspace")],
    ];
    for (const [title, items] of groups) {
      if (!items.length) continue;
      const h = document.createElement("div");
      h.className = "sub-header";
      h.textContent = `${title} (${items.length})`;
      container.append(h);
      for (const d of items) container.append(makeDepRow({ ...d, scope: undefined }));
    }
    return;
  }

  if (project.kind === "npm") {
    const prod = deps.filter((d) => d.scope !== "dev");
    const dev = deps.filter((d) => d.scope === "dev");
    if (prod.length) {
      const h = document.createElement("div");
      h.className = "sub-header";
      h.textContent = `dependencies (${prod.length})`;
      container.append(h);
      for (const d of prod) container.append(makeDepRow(d));
    }
    if (dev.length) {
      const h = document.createElement("div");
      h.className = "sub-header";
      h.textContent = `devDependencies (${dev.length})`;
      container.append(h);
      for (const d of dev) container.append(makeDepRow({ ...d, scope: undefined }));
    }
    return;
  }

  if (project.kind === "dotnet") {
    const nuget = deps.filter((d) => d.scope !== "project");
    const projectRefs = deps.filter((d) => d.scope === "project");
    if (nuget.length) {
      const h = document.createElement("div");
      h.className = "sub-header";
      h.textContent = `NuGet 包 (${nuget.length})`;
      container.append(h);
      for (const d of nuget) container.append(makeDepRow({ ...d, scope: undefined }));
    }
    if (projectRefs.length) {
      const h = document.createElement("div");
      h.className = "sub-header";
      h.textContent = `项目引用 (${projectRefs.length})`;
      container.append(h);
      for (const d of projectRefs) container.append(makeDepRow({ ...d, scope: "project" }));
    }
    return;
  }

  for (const d of deps) container.append(makeDepRow(d));
}

function renderProjectBody(block, project, query) {
  const matchTask = (t) =>
    !query ||
    t.label.toLowerCase().includes(query) ||
    (t.description || "").toLowerCase().includes(query);
  const matchDep = (d) =>
    !query ||
    d.name.toLowerCase().includes(query) ||
    (d.version || "").toLowerCase().includes(query);

  const lifecycles = project.lifecycles.filter(matchTask);
  const deps = project.dependencies.filter(matchDep);

  // --- 1. Maven: Classic IntelliJ IDEA Maven Tool Window (生命周期 / 插件 / 依赖项) ---
  if (project.kind === "maven") {
    const lcKey = `${project.id}:lifecycle`;
    const { row: lcRow, open: lcOpen } = makeGroupRow(lcKey, ICONS.folder, "生命周期", String(lifecycles.length), !!query && lifecycles.length > 0);
    block.append(lcRow);
    if (lcOpen) {
      for (const t of lifecycles) block.append(makeTaskRow(project, t));
    }

    const plugins = project.plugins.filter(
      (p) => !query || p.label.toLowerCase().includes(query) || p.goals.some(matchTask),
    );
    const plKey = `${project.id}:plugins`;
    const { row: plRow, open: plOpen } = makeGroupRow(plKey, ICONS.plug, "插件", String(plugins.length), !!query && plugins.length > 0);
    block.append(plRow);
    if (plOpen) {
      for (const pl of plugins) {
        const subKey = `${project.id}:plugin:${pl.id}`;
        const subOpen = expanded.has(subKey) || !!query;
        const pRow = document.createElement("div");
        pRow.className = "leaf-row";
        const chev = document.createElement("span");
        chev.className = "chev";
        chev.textContent = subOpen ? "▾" : "▸";
        const ic = document.createElement("span");
        ic.className = "leaf-icon";
        ic.innerHTML = ICONS.plug;
        const lb = document.createElement("span");
        lb.className = "leaf-label";
        lb.textContent = pl.label;
        const ds = document.createElement("span");
        ds.className = "leaf-desc";
        ds.textContent = pl.description || "";
        pRow.append(chev, ic, lb, ds);
        pRow.addEventListener("click", () => toggleKey(subKey));
        block.append(pRow);
        if (subOpen) {
          for (const g of pl.goals.filter(matchTask)) {
            block.append(makeTaskRow(project, g, 3));
          }
        }
      }
    }

    renderDependenciesGroup(block, project, deps, "依赖项", !!query && deps.length > 0);
    return;
  }

  // --- 2. Gradle: Tasks + Dependencies ---
  if (project.kind === "gradle") {
    const lcKey = `${project.id}:lifecycle`;
    const { row: lcRow, open: lcOpen } = makeGroupRow(lcKey, ICONS.folder, "Tasks", String(lifecycles.length), !!query && lifecycles.length > 0);
    block.append(lcRow);
    if (lcOpen) {
      for (const t of lifecycles) block.append(makeTaskRow(project, t));
    }
    renderDependenciesGroup(block, project, deps, "依赖项", !!query && deps.length > 0);
    return;
  }

  // --- 3. Go: GoLand Quick Strip (build / mod tidy / download / test / vet) + Direct/Indirect Deps ---
  if (project.kind === "go") {
    if (!query) {
      const strip = document.createElement("div");
      strip.className = "quick-strip";
      const quickDefs = [
        ["compile", "编译 build", "primary"],
        ["sync", "整理依赖 tidy", "sync"],
        ["download", "下载 download", ""],
        ["test", "测试 test", ""],
        ["vet", "检查 vet", ""],
      ];
      for (const [id, text, cls] of quickDefs) {
        const task = project.lifecycles.find((t) => t.id === id);
        if (!task) continue;
        strip.append(
          pillBtn(text, `${task.command} ${task.args.join(" ")}`, cls, () => {
            vscode.postMessage({ type: "runTask", projectId: project.id, taskId: task.id });
          }),
        );
      }
      block.append(strip);
    } else if (lifecycles.length) {
      for (const t of lifecycles) block.append(makeTaskRow(project, t));
    }
    renderDependenciesGroup(block, project, deps, "Go 模块依赖 (go.mod)", !!query && deps.length > 0);
    return;
  }

  // --- 4. Rust / Cargo: RustRover Cargo Quick Bar + Cargo Dependencies ---
  if (project.kind === "rust") {
    if (!query) {
      const strip = document.createElement("div");
      strip.className = "quick-strip";
      const quickDefs = [
        ["check", "check", ""],
        ["compile", "build", "primary"],
        ["release", "build --release", "rust-rel"],
        ["sync", "fetch 依赖", "sync"],
        ["test", "test", ""],
        ["clean", "clean", ""],
      ];
      for (const [id, text, cls] of quickDefs) {
        const task = project.lifecycles.find((t) => t.id === id);
        if (!task) continue;
        strip.append(
          pillBtn(text, `${task.command} ${task.args.join(" ")}`, cls, () => {
            vscode.postMessage({ type: "runTask", projectId: project.id, taskId: task.id });
          }),
        );
      }
      block.append(strip);
    } else if (lifecycles.length) {
      for (const t of lifecycles) block.append(makeTaskRow(project, t));
    }
    renderDependenciesGroup(block, project, deps, "Crates 依赖 (Cargo.toml)", !!query && deps.length > 0);
    return;
  }

  // --- 5. Node / TS / Vue / React: Package Manager Strip + Scripts + Dependencies ---
  if (project.kind === "npm") {
    const pm = project.packageManager || "npm";
    if (!query) {
      const strip = document.createElement("div");
      strip.className = "quick-strip";
      const syncTask = project.lifecycles.find((t) => t.role === "sync");
      if (syncTask) {
        strip.append(
          pillBtn(`${pm} install`, `${syncTask.command} ${syncTask.args.join(" ")}`, "sync", () => {
            vscode.postMessage({ type: "runTask", projectId: project.id, taskId: syncTask.id });
          }),
        );
      }
      for (const ct of project.lifecycles.filter((t) => t.role === "compile")) {
        strip.append(
          pillBtn(ct.label, ct.description || ct.label, "primary", () => {
            vscode.postMessage({ type: "runTask", projectId: project.id, taskId: ct.id });
          }),
        );
      }
      block.append(strip);
    } else {
      const nonScriptLifecycles = lifecycles.filter((t) => !t.id.startsWith("script:"));
      for (const t of nonScriptLifecycles) block.append(makeTaskRow(project, t));
    }

    const scripts = (project.plugins[0]?.goals || []).filter(matchTask);
    const scKey = `${project.id}:scripts`;
    const { row: scRow, open: scOpen } = makeGroupRow(scKey, ICONS.folder, `${pm} 脚本`, String(scripts.length), !!query && scripts.length > 0);
    block.append(scRow);
    if (scOpen) {
      for (const s of scripts) block.append(makeTaskRow(project, s));
    }

    renderDependenciesGroup(block, project, deps, "依赖项 (package.json)", !!query && deps.length > 0);
    return;
  }

  // --- 6. Python: Package Sync + Compile Check + Pytest + Python Packages ---
  if (project.kind === "python") {
    if (!query) {
      const strip = document.createElement("div");
      strip.className = "quick-strip";
      for (const t of project.lifecycles) {
        const cls = t.role === "sync" ? "sync" : t.role === "compile" ? "primary" : "";
        const shortLabel =
          t.role === "sync"
            ? t.label
            : t.role === "compile"
              ? "语法编译检查"
              : t.label;
        strip.append(
          pillBtn(shortLabel, `${t.command} ${t.args.join(" ")}`, cls, () => {
            vscode.postMessage({ type: "runTask", projectId: project.id, taskId: t.id });
          }),
        );
      }
      block.append(strip);
    } else if (lifecycles.length) {
      for (const t of lifecycles) block.append(makeTaskRow(project, t));
    }
    renderDependenciesGroup(block, project, deps, "Python 依赖包", !!query && deps.length > 0);
    return;
  }

  // --- 7. .NET: Solution / Project Quick Strip + NuGet & Project References ---
  if (project.kind === "dotnet") {
    if (!query) {
      const strip = document.createElement("div");
      strip.className = "quick-strip";
      const quickDefs = [
        ["sync", "restore 依赖", "sync"],
        ["compile", "build 编译", "primary"],
        ["test", "test 测试", ""],
        ["publish", "publish 发布", "rust-rel"],
        ["clean", "clean 清理", ""],
      ];
      for (const [id, text, cls] of quickDefs) {
        const task = project.lifecycles.find((t) => t.id === id);
        if (!task) continue;
        strip.append(
          pillBtn(text, `${task.command} ${task.args.join(" ")}`, cls, () => {
            vscode.postMessage({ type: "runTask", projectId: project.id, taskId: task.id });
          }),
        );
      }
      block.append(strip);
    } else if (lifecycles.length) {
      for (const t of lifecycles) block.append(makeTaskRow(project, t));
    }
    renderDependenciesGroup(block, project, deps, "NuGet / 项目引用", !!query && deps.length > 0);
  }
}

function renderLangTabs() {
  const tabs = $("langTabs");
  const kinds = Array.from(new Set(state.projects.map((p) => p.kind)));
  if (activeLang !== "all" && !kinds.includes(activeLang)) {
    activeLang = "all";
  }
  if (kinds.length <= 1) {
    activeLang = "all";
    tabs.classList.add("hidden");
    tabs.replaceChildren();
    return;
  }
  tabs.classList.remove("hidden");
  tabs.replaceChildren();
  const makeTab = (key, label) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "lang-tab" + (activeLang === key ? " active" : "");
    btn.textContent = label;
    btn.addEventListener("click", () => {
      activeLang = key;
      render();
    });
    return btn;
  };
  tabs.append(makeTab("all", `全部 (${state.projects.length})`));
  for (const kind of kinds) {
    const cnt = state.projects.filter((p) => p.kind === kind).length;
    tabs.append(makeTab(kind, `${KIND_LABELS[kind] || kind} (${cnt})`));
  }
}

function render() {
  $("btnSkipTests").classList.toggle("active", !!state.skipTests);
  $("skipBadge").classList.toggle("hidden", !state.skipTests);
  $("btnStop").disabled = !state.runningCount;

  const hasJvm = state.projects.some((p) => p.kind === "maven" || p.kind === "gradle");
  $("btnSkipTests").classList.toggle("hidden", state.projects.length > 0 && !hasJvm);

  renderLangTabs();

  const content = $("content");
  content.replaceChildren();

  if (state.loading && !state.projects.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "正在扫描工作区构建项目与依赖…";
    content.append(empty);
    $("statusText").textContent = "扫描中…";
    return;
  }

  const query = $("search").value.trim().toLowerCase();
  const visible = state.projects.filter((p) => {
    if (activeLang !== "all" && p.kind !== activeLang) return false;
    if (!query) return true;
    return (
      p.name.toLowerCase().includes(query) ||
      p.relativeDir.toLowerCase().includes(query) ||
      p.lifecycles.some((t) => t.label.toLowerCase().includes(query) || (t.description || "").toLowerCase().includes(query)) ||
      p.plugins.some(
        (pl) =>
          pl.label.toLowerCase().includes(query) ||
          pl.goals.some((g) => g.label.toLowerCase().includes(query) || (g.description || "").toLowerCase().includes(query)),
      ) ||
      p.dependencies.some((d) => d.name.toLowerCase().includes(query) || (d.version || "").toLowerCase().includes(query))
    );
  });

  if (!visible.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = query
      ? "没有匹配的构建模块、任务或依赖"
      : "未检测到 Maven / Gradle / Go / Cargo / npm / Python / .NET 构建文件。";
    content.append(empty);
    $("statusText").textContent = `${state.projects.length} 个构建项目`;
    return;
  }

  for (const project of visible) {
    const block = document.createElement("div");
    block.className = `proj k-${project.kind}`;
    const isOpen = expanded.has(project.id) || !!query;

    const head = document.createElement("div");
    head.className = "proj-head";
    head.title = `${project.name} (${project.file})`;

    const chev = document.createElement("span");
    chev.className = "chev";
    chev.textContent = isOpen ? "▾" : "▸";

    const title = document.createElement("div");
    title.className = "proj-title";
    const nameEl = document.createElement("span");
    nameEl.className = "proj-name";
    nameEl.textContent = project.name;
    title.append(nameEl);

    const metaParts = [];
    if (project.isRoot) metaParts.push("(root)");
    if (project.version) metaParts.push(project.version);
    if (project.relativeDir !== ".") metaParts.push(project.relativeDir);
    if (metaParts.length) {
      const metaEl = document.createElement("span");
      metaEl.className = "proj-meta";
      metaEl.textContent = metaParts.join(" · ");
      title.append(metaEl);
    }

    const actions = document.createElement("div");
    actions.className = "proj-actions";
    actions.append(
      miniBtn(ICONS.hammer, `编译 ${project.name}`, "green", () => {
        vscode.postMessage({ type: "compileProject", projectId: project.id });
      }),
      miniBtn(ICONS.sync, `加载 / 同步 ${project.name} 依赖`, "blue", () => {
        vscode.postMessage({ type: "syncProject", projectId: project.id });
      }),
      miniBtn(ICONS.file, `打开 ${project.file}`, "", () => {
        vscode.postMessage({ type: "openFile", projectId: project.id });
      }),
    );

    head.append(chev, makeMark(project), title, actions);
    head.addEventListener("click", () => toggleKey(project.id));
    block.append(head);

    if (isOpen) {
      renderProjectBody(block, project, query);
    }
    content.append(block);
  }

  const totalDeps = visible.reduce((sum, p) => sum + p.dependencies.length, 0);
  $("statusText").textContent = state.runningCount
    ? `构建运行中 (${state.runningCount}) · ${visible.length} 个模块`
    : `${visible.length} 个模块 · ${totalDeps} 项依赖`;
}

// Toolbar events
$("btnRefresh").addEventListener("click", () => {
  setError("");
  vscode.postMessage({ type: "refresh" });
});
$("btnSyncAll").addEventListener("click", () => {
  setError("");
  vscode.postMessage({ type: "syncAll" });
});
$("btnCompileAll").addEventListener("click", () => {
  setError("");
  vscode.postMessage({ type: "compileAll" });
});
$("btnSkipTests").addEventListener("click", () => {
  setError("");
  vscode.postMessage({ type: "toggleSkipTests" });
});
$("btnCustom").addEventListener("click", () => {
  setError("");
  vscode.postMessage({ type: "custom" });
});
$("btnStop").addEventListener("click", () => {
  vscode.postMessage({ type: "stop" });
});
$("btnExpandAll").addEventListener("click", () => {
  for (const p of state.projects) {
    expanded.add(p.id);
    expanded.add(`${p.id}:lifecycle`);
    expanded.add(`${p.id}:scripts`);
    expanded.add(`${p.id}:plugins`);
    for (const pl of p.plugins || []) {
      expanded.add(`${p.id}:plugin:${pl.id}`);
    }
    expanded.add(`${p.id}:deps`);
  }
  render();
});
$("btnCollapseAll").addEventListener("click", () => {
  expanded.clear();
  render();
});
let searchTimer = 0;
$("search").addEventListener("input", () => {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    searchTimer = 0;
    render();
  }, 120);
});

window.addEventListener("message", ({ data }) => {
  if (data.type === "loading") {
    state.loading = !!data.loading;
    render();
    return;
  }
  if (data.type === "status") {
    state.skipTests = !!data.skipTests;
    state.runningCount = data.runningCount || 0;
    $("btnSkipTests").classList.toggle("active", state.skipTests);
    $("skipBadge").classList.toggle("hidden", !state.skipTests);
    $("btnStop").disabled = !state.runningCount;
    return;
  }
  if (data.type === "error") {
    setError(data.message);
    return;
  }
  if (data.type !== "state") return;
  state = {
    loading: !!data.loading,
    projects: data.projects || [],
    skipTests: !!data.skipTests,
    runningCount: data.runningCount || 0,
  };
  if (!initializedExpand && state.projects.length) {
    initializedExpand = true;
    const first = state.projects[0];
    expanded.add(first.id);
    expanded.add(`${first.id}:lifecycle`);
    expanded.add(`${first.id}:scripts`);
    if (first.kind !== "maven" && first.kind !== "gradle") {
      expanded.add(`${first.id}:deps`);
    }
  }
  render();
});

vscode.postMessage({ type: "ready" });
