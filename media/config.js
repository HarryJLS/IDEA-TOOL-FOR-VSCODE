const vscode = acquireVsCodeApi();
const $ = (id) => document.getElementById(id);

const simpleFields = [
  "name",
  "kind",
  "framework",
  "root",
  "entry",
  "cwd",
  "args",
  "vmArgs",
  "mainClass",
  "module",
  "activeProfiles",
  "goKind",
  "package",
  "bin",
  "command",
  "interpreter",
  "toolchainPath",
  "pythonModule",
  "packageManager",
];

let state = {
  configs: [],
  roots: [],
  selected: "",
  warnings: [],
  runningIds: [],
  runningCount: 0,
};
let current = undefined;
let toolchains = [];
let toolchainsLoading = false;
let javaProjects = [];
let projectSdks = [];

function javaSdkValue(value) {
  return (value || "").replace(/[\\/]bin[\\/]java(?:\.exe)?$/i, "");
}

function runtimeKind(kind) {
  return kind === "npm" || kind === "typescript" ? "node" : kind;
}

function defaultOptionText(kind, projectInfo, moduleName) {
  if (!projectInfo) return "项目 / 系统默认";
  if (kind === "java") {
    const inherited = (moduleName && projectInfo.java?.modules?.[moduleName]) || projectInfo.java?.name;
    if (inherited) return (moduleName && projectInfo.java?.modules?.[moduleName] ? `'${moduleName}' 模块的 SDK` : "项目 SDK") + " · " + inherited;
  } else if (kind === "go") {
    const modSdk = moduleName && projectInfo.go?.modules?.[moduleName];
    const inherited = projectInfo.go?.goroot || modSdk || projectInfo.go?.sdkName;
    if (inherited) return "项目 Go SDK · " + inherited;
  } else if (kind === "python") {
    const inherited = (moduleName && projectInfo.python?.modules?.[moduleName]) || projectInfo.python?.sdkName;
    if (inherited) return "项目 Python SDK · " + inherited;
  } else if (kind === "node") {
    if (projectInfo.node?.interpreter) return "项目 Node · " + projectInfo.node.interpreter;
  } else if (kind === "rust") {
    const inherited = current?.rustChannel || projectInfo.rust?.channel || projectInfo.rust?.toolchainHome;
    if (inherited) return "项目 Rust 工具链 · " + inherited;
  }
  return "项目 / 系统默认";
}

function renderToolchains(selected = $("toolchainPath").value) {
  const kind = runtimeKind($("kind").value);
  const select = $("toolchainPath");
  const rootVal = $("root").value;
  const projectInfo =
    projectSdks.find((p) => p.root === rootVal) ||
    (() => {
      const jp = javaProjects.find((p) => p.root === rootVal);
      return jp ? { root: jp.root, java: jp } : undefined;
    })();
  const moduleName = $("module").value;
  const options = [new Option(defaultOptionText(kind, projectInfo, moduleName), "")];
  const seenValues = new Set([""]);
  const seenJavaHomes = new Set();
  for (const item of toolchains.filter((item) => item.kind === kind)) {
    const javaHome = kind === "java" ? item.javaHome || javaSdkValue(item.path) : "";
    const value = kind === "java" ? item.sdkName || javaHome : item.path;
    if (seenValues.has(value)) continue;
    if (kind === "java" && !item.sdkName && javaHome && seenJavaHomes.has(javaHome) && selected !== value) continue;
    seenValues.add(value);
    if (kind === "java" && !item.error && javaHome) seenJavaHomes.add(javaHome);
    const titlePart =
      kind === "java"
        ? item.sdkName
          ? `${item.sdkName} · ${item.version}`
          : `${item.version} · ${value}`
        : kind === "rust" && item.toolchainName
          ? `${item.toolchainName} (${item.version})`
          : item.sdkName
            ? `${item.sdkName} (${item.version}) · ${value}`
            : `${item.version} · ${value}`;
    const label = item.error
      ? `不可用 · ${item.sdkName || item.path}`
      : `${titlePart} (${item.sources.join(" / ")})`;
    const option = new Option(label, value);
    option.disabled = !!item.error;
    option.title = item.error || label;
    options.push(option);
  }
  if (selected && !options.some((option) => option.value === selected))
    options.push(new Option(`已配置 · ${selected}`, selected));
  select.replaceChildren(...options);
  select.value = selected || "";
  $("toolchainLabel").textContent =
    kind === "java"
      ? "运行 JDK"
      : kind === "go"
        ? "Go SDK / 编译器"
        : kind === "rust"
          ? "Rust / Cargo 工具链"
          : kind === "python"
            ? "Python 解释器"
            : kind === "node"
              ? "Node.js 版本"
              : "工具链版本";
  const invalid = toolchains.find((item) => item.kind === kind && (item.sdkName || item.javaHome || item.path) === selected && item.error);
  let hint = "自动合并系统安装、JetBrains SDK 与全局自定义路径；所选版本用于运行及调试。";
  if (toolchainsLoading) {
    hint = "正在扫描已安装版本…";
  } else if (invalid) {
    hint = invalid.error;
  } else if (kind === "java") {
    hint =
      "默认继承 .idea 项目 / 模块 SDK" +
      (projectInfo?.java?.languageLevel ? `（语言级别 ${projectInfo.java.languageLevel}）` : "") +
      "；选择其他 JDK 按 IDEA 原生 JRE 字段保存。";
  } else if (kind === "go") {
    hint =
      "默认继承 .idea GoLand GOROOT / 项目 Go SDK" +
      (projectInfo?.go?.goModVersion ? `（go.mod 声明 ${projectInfo.go.goModVersion}）` : "") +
      "；选择特定 Go 版本将同时切换运行与调试编译器（自动设置 GOROOT 与 GOTOOLCHAIN=local）。";
  } else if (kind === "rust") {
    hint =
      "默认继承 rust-toolchain / .idea 配置" +
      (projectInfo?.rust?.channel ? `（${projectInfo.rust.channel}）` : "") +
      "；选择 rustup 工具链将同时用于 cargo run 与调试编译。";
  } else if (kind === "python") {
    hint = "自动扫描项目 .venv / venv、Conda、pyenv、uv 与 PyCharm SDK；保存时同步写入 SDK_HOME 与使用模块 SDK 开关。";
  } else if (kind === "node") {
    hint = "自动扫描 nvm / fnm / Volta / Homebrew 与 WebStorm Node；Node 配置保存 path-to-node，npm 配置保存 node-interpreter。";
  }
  $("toolchainHint").textContent = hint;
  $("refreshToolchains").disabled = toolchainsLoading;
}
let dirty = false;
let collapsedGroups = new Set();
let showEnvFiles = false;
let showDebugJson = false;
let allowParallel = false;

const TEMPLATES = [
  { label: "Java / Spring Boot", kind: "java", framework: "spring-boot", name: "Spring Boot App", entry: "", mainClass: "com.example.Application" },
  { label: "Go Application", kind: "go", framework: "", name: "Go Web", entry: ".", goKind: "DIRECTORY" },
  { label: "Rust / Cargo", kind: "rust", framework: "", name: "Cargo Run", entry: "src/main.rs", command: "run" },
  { label: "Python / Web", kind: "python", framework: "", name: "Python App", entry: "app.py" },
  { label: "TypeScript", kind: "typescript", framework: "typescript", name: "TypeScript Server", entry: "src/index.ts" },
  { label: "Vue (npm / vite)", kind: "npm", framework: "vue", name: "Vue Dev", entry: "dev", packageManager: "npm" },
  { label: "React (npm / vite)", kind: "npm", framework: "react", name: "React Dev", entry: "dev", packageManager: "npm" },
  { label: "Node.js", kind: "node", framework: "", name: "Node Server", entry: "server.js" },
  { label: "npm 脚本", kind: "npm", framework: "", name: "npm dev", entry: "dev", packageManager: "npm" },
  { label: "Shell 自定义命令", kind: "shell", framework: "", name: "Shell Script", entry: "", command: "" },
];

function badgeMeta(c) {
  if (!c) return { text: "?", cls: "b-other", group: "其他" };
  const fw = (c.framework || "").toLowerCase();
  if (fw === "vue" || fw === "nuxt") return { text: "V", cls: "b-vue", group: "Vue" };
  if (fw === "react" || fw === "nextjs") return { text: "R", cls: "b-react", group: "React" };
  if (fw === "spring-boot") return { text: "SB", cls: "b-spring", group: "Java / Spring Boot" };
  if (fw === "nestjs") return { text: "NS", cls: "b-ts", group: "TypeScript" };
  switch (c.kind) {
    case "java": return { text: "J", cls: "b-java", group: "Java / Spring Boot" };
    case "go": return { text: "Go", cls: "b-go", group: "Go" };
    case "rust": return { text: "Rs", cls: "b-rust", group: "Rust / Cargo" };
    case "python": return { text: "Py", cls: "b-python", group: "Python" };
    case "typescript": return { text: "TS", cls: "b-ts", group: "TypeScript" };
    case "node": return { text: "JS", cls: "b-node", group: "Node.js" };
    case "npm": return { text: "npm", cls: "b-npm", group: "npm / 前端" };
    case "shell": return { text: "SH", cls: "b-shell", group: "Shell" };
    default: return { text: "?", cls: "b-other", group: "其他" };
  }
}

function makeBadge(c, running = false) {
  const wrap = document.createElement("span");
  wrap.className = "chooser-icon-wrap";
  const m = badgeMeta(c);
  const b = document.createElement("span");
  b.className = "lang-badge " + m.cls;
  b.textContent = m.text;
  wrap.append(b);
  if (running) {
    const dot = document.createElement("span");
    dot.className = "status-dot";
    wrap.append(dot);
  }
  return wrap;
}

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

function addEnvRow(key = "", value = "") {
  const row = document.createElement("div");
  row.className = "env-row";
  const k = document.createElement("input");
  k.placeholder = "变量名 (例如 PORT)";
  k.value = key;
  k.dataset.envKey = "1";
  const v = document.createElement("input");
  v.placeholder = "变量值";
  v.value = value;
  v.dataset.envVal = "1";
  const rm = document.createElement("button");
  rm.type = "button";
  rm.className = "icon-btn";
  rm.textContent = "×";
  rm.title = "删除该环境变量";
  rm.addEventListener("click", () => {
    row.remove();
    dirty = true;
  });
  k.addEventListener("input", () => (dirty = true));
  v.addEventListener("input", () => (dirty = true));
  row.append(k, v, rm);
  $("envRows").append(row);
}

function renderEnvTable(env) {
  const container = $("envRows");
  container.replaceChildren();
  const entries = Object.entries(env || {});
  if (!entries.length) {
    addEnvRow("", "");
  } else {
    for (const [k, v] of entries) addEnvRow(k, String(v));
  }
}

function readEnvTable() {
  const env = {};
  for (const row of $("envRows").querySelectorAll(".env-row")) {
    const k = row.querySelector("[data-env-key]").value.trim();
    const v = row.querySelector("[data-env-val]").value;
    if (!k) continue;
    if (/[=\0\s]/.test(k)) throw new Error(`环境变量名无效: ${k}`);
    if (Object.hasOwn(env, k)) throw new Error(`环境变量名重复: ${k}`);
    Object.defineProperty(env, k, { value: v, enumerable: true, configurable: true, writable: true });
  }
  return env;
}

function updateFieldVisibility(initialToolchain, skipToolchains = false) {
  const kind = $("kind").value;
  document.querySelectorAll("[data-kind]").forEach((el) => {
    const kinds = el.dataset.kind.split(",");
    el.classList.toggle("hidden", !kinds.includes(kind));
  });
  const multiRoot = state.roots.length > 1;
  document.querySelectorAll('[data-row="root"]').forEach((el) => {
    el.classList.toggle("hidden", !multiRoot);
  });

  // Dynamic labels & placeholders
  const entryLabel = $("entryLabel");
  const entryInput = $("entry");
  const vmLabel = $("vmArgsLabel");
  const vmInput = $("vmArgs");
  const cmdLabel = $("commandLabel");

  if (kind === "npm") {
    entryLabel.textContent = "脚本名称 (Script)";
    entryInput.placeholder = "dev / serve / start / preview";
  } else if (kind === "go") {
    entryLabel.textContent = "Go 目标路径";
    entryInput.placeholder = ". / ./cmd/server / main.go";
    vmLabel.textContent = "Go 工具参数";
    vmInput.placeholder = "-race -tags=dev";
  } else if (kind === "python") {
    entryLabel.textContent = "Python 脚本路径";
    entryInput.placeholder = "app.py / manage.py";
  } else if (kind === "typescript") {
    entryLabel.textContent = "TypeScript 入口文件";
    entryInput.placeholder = "src/server.ts / src/main.ts";
    vmLabel.textContent = "运行时参数";
    vmInput.placeholder = "--inspect";
  } else if (kind === "node") {
    entryLabel.textContent = "JS 入口文件";
    entryInput.placeholder = "server.js";
    vmLabel.textContent = "Node 参数";
    vmInput.placeholder = "--max-old-space-size=4096";
  } else if (kind === "java") {
    vmLabel.textContent = "JVM 参数 (VM Options)";
    vmInput.placeholder = "-Xms256m -Xmx1g -Dserver.port=8080";
  } else if (kind === "rust") {
    cmdLabel.textContent = "Cargo 命令";
  } else if (kind === "shell") {
    entryLabel.textContent = "脚本文件（可选）";
    entryInput.placeholder = "scripts/start.sh";
    cmdLabel.textContent = "命令";
  }

  $("envFilesSection").classList.toggle("hidden", !showEnvFiles);
  $("debugSection").classList.toggle("hidden", !showDebugJson);

  // Chips
  const chips = $("chips");
  chips.replaceChildren();
  if (allowParallel) {
    const chip = document.createElement("span");
    chip.className = "chip";
    chip.textContent = "允许多个实例 ";
    const x = document.createElement("button");
    x.type = "button";
    x.textContent = "×";
    x.addEventListener("click", () => {
      allowParallel = false;
      dirty = true;
      updateFieldVisibility();
    });
    chip.append(x);
    chips.append(chip);
  }
  chips.classList.toggle("hidden", chips.childElementCount === 0);

  // Update form icon
  $("formIcon").replaceChildren(
    makeBadge({ kind, framework: $("framework").value }),
  );
  if (!skipToolchains) renderToolchains(initialToolchain);
}

function show(config) {
  current = config;
  dirty = false;
  for (const field of simpleFields) {
    if (field === "toolchainPath") continue;
    const el = $(field);
    if (!el) continue;
    el.value =
      config?.[field] ??
      (field === "cwd"
        ? "."
        : field === "root"
          ? state.roots[0] || ""
          : field === "kind"
            ? "java"
            : field === "packageManager"
              ? "npm"
              : field === "goKind"
                ? "DIRECTORY"
                : "");
  }
  const initialToolchain =
    config?.kind === "java"
      ? config.javaSdk || javaSdkValue(config.toolchainPath)
      : config?.toolchainPath ||
        ((config?.kind === "python" || config?.kind === "node") && config?.interpreter && config.interpreter !== "project"
          ? config.interpreter
          : "");
  allowParallel = !!config?.allowParallel;
  showEnvFiles = !!(config?.envFiles && config.envFiles.length);
  $("envFiles").value = (config?.envFiles || []).join(", ");
  const hasDebug = config?.debug && Object.keys(config.debug).length > 0;
  showDebugJson = !!hasDebug;
  $("debugOptions").value = hasDebug ? JSON.stringify(config.debug, null, 2) : "";
  renderEnvTable(config?.env || {});
  $("source").textContent =
    config?.source || "新配置将保存在 .idea/runConfigurations/ 目录中";
  setError(config?.unsupportedReason || "");
  updateFieldVisibility(initialToolchain);
}

function read() {
  const env = readEnvTable();
  const rawDebug = $("debugOptions").value.trim();
  const debug = rawDebug ? JSON.parse(rawDebug) : undefined;
  if (rawDebug && (!debug || typeof debug !== "object" || Array.isArray(debug))) {
    throw new Error("高级调试配置必须为 JSON 对象");
  }
  const envFiles = $("envFiles")
    .value.split(/[,;\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const c = {
    ...(current || {}),
    id: current?.id || "",
    env,
    allowParallel,
    envFiles: envFiles.length ? envFiles : undefined,
    debug,
  };
  for (const field of simpleFields) {
    const el = $(field);
    if (!el) continue;
    const val = el.value;
    if (
      ["framework", "activeProfiles", "mainClass", "module", "package", "bin", "command", "interpreter", "toolchainPath", "pythonModule", "packageManager", "goKind"].includes(field)
    ) {
      c[field] = val || undefined;
    } else {
      c[field] = val;
    }
  }
  if (c.kind === "java") {
    c.javaSdk = c.toolchainPath || undefined;
    delete c.toolchainPath;
  } else {
    delete c.javaSdk;
  }
  if (c.kind === "python" || c.kind === "node") {
    delete c.interpreter;
  }
  if (c.kind !== current?.kind) {
    delete c.ideaType;
    delete c.unsupportedReason;
  }
  return c;
}

function send(type) {
  try {
    setError("");
    vscode.postMessage({ type, config: read(), originalId: current?.id });
  } catch (e) {
    setError(e.message);
  }
}

function selectConfig(id) {
  try {
    setError("");
    vscode.postMessage({ type: "select", id, ...(dirty ? { config: read(), originalId: current?.id } : {}) });
  } catch (error) {
    setError(error.message);
  }
}

function closeMenus() {
  $("chooserMenu").classList.add("hidden");
  $("addMenu").classList.add("hidden");
  $("modifyMenu").classList.add("hidden");
}

function renderTopWidget() {
  const runningSet = new Set(state.runningIds || []);
  const selectedCfg = state.configs.find((c) => c.id === state.selected);
  const isRunning = selectedCfg ? runningSet.has(selectedCfg.id) : false;

  $("chooserIcon").replaceChildren();
  if (selectedCfg) {
    $("chooserIcon").append(makeBadge(selectedCfg, isRunning));
  }
  $("chooserLabel").textContent = selectedCfg
    ? selectedCfg.name
    : "选择 / 新建启动配置";

  const showRerun = isRunning && !selectedCfg?.allowParallel;
  $("topRun").classList.toggle("hidden", showRerun);
  $("topRerun").classList.toggle("hidden", !showRerun);
  $("topDebug").classList.toggle("hidden", showRerun);

  const count = state.runningCount || 0;
  for (const id of ["topStop", "footerStop"]) {
    $(id).disabled = count === 0;
    $(id).title = !count ? "停止 / 终止进程（暂无运行进程）" : state.stopTarget ? `终止 ${state.stopTarget} 的进程` : "终止所有运行中的进程";
  }
  if (count > 1) {
    $("stopBadge").textContent = String(count);
    $("stopBadge").classList.remove("hidden");
  } else {
    $("stopBadge").classList.add("hidden");
  }

  $("status").textContent = `${state.configs.length} 个配置`;

  if (!$("chooserMenu").classList.contains("hidden")) {
    renderChooserMenu();
  }
}

function renderChooserMenu() {
  const runningSet = new Set(state.runningIds || []);
  const menu = $("chooserMenu");
  menu.replaceChildren();
  const grouped = groupConfigs(state.configs);
  for (const [groupName, items] of grouped) {
    const sec = document.createElement("div");
    sec.className = "menu-section";
    sec.textContent = groupName;
    menu.append(sec);
    for (const c of items) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "menu-item" + (c.id === state.selected ? " active" : "");
      btn.append(makeBadge(c, runningSet.has(c.id)));
      const name = document.createElement("span");
      name.className = "tree-name";
      name.textContent = c.name;
      btn.append(name);
      btn.addEventListener("click", () => {
        closeMenus();
        selectConfig(c.id);
      });
      menu.append(btn);
    }
  }
  if (state.configs.length) {
    const sep = document.createElement("div");
    sep.className = "menu-sep";
    menu.append(sep);
  }
  const fileItem = document.createElement("button");
  fileItem.type = "button";
  fileItem.className = "menu-item";
  fileItem.textContent = "▷ 运行当前文件";
  fileItem.addEventListener("click", () => {
    closeMenus();
    vscode.postMessage({ type: "currentFile" });
  });
  menu.append(fileItem);

  const editItem = document.createElement("button");
  editItem.type = "button";
  editItem.className = "menu-item";
  editItem.textContent = "编辑配置…";
  editItem.addEventListener("click", () => {
    closeMenus();
    $("name").focus();
  });
  menu.append(editItem);

  const addItem = document.createElement("button");
  addItem.type = "button";
  addItem.className = "menu-item";
  addItem.textContent = "＋ 新建启动配置";
  addItem.addEventListener("click", () => {
    closeMenus();
    createFromTemplate(TEMPLATES[0]);
  });
  menu.append(addItem);

  const discItem = document.createElement("button");
  discItem.type = "button";
  discItem.className = "menu-item";
  discItem.textContent = "自动识别项目入口...";
  discItem.addEventListener("click", () => {
    closeMenus();
    vscode.postMessage({ type: "discover" });
  });
  menu.append(discItem);
}

function groupConfigs(configs) {
  const map = new Map();
  for (const c of configs) {
    const g = badgeMeta(c).group;
    if (!map.has(g)) map.set(g, []);
    map.get(g).push(c);
  }
  return Array.from(map.entries());
}

function renderTree() {
  const tree = $("tree");
  tree.replaceChildren();
  const q = $("filterInput").value.trim().toLowerCase();
  const runningSet = new Set(state.runningIds || []);
  const filtered = q
    ? state.configs.filter(
        (c) =>
          c.name.toLowerCase().includes(q) ||
          c.kind.toLowerCase().includes(q) ||
          (c.framework || "").toLowerCase().includes(q) ||
          (c.entry || "").toLowerCase().includes(q) ||
          (c.mainClass || "").toLowerCase().includes(q),
      )
    : state.configs;

  if (!filtered.length) {
    const empty = document.createElement("div");
    empty.className = "tree-empty";
    empty.textContent = q
      ? "没有匹配的启动配置"
      : "暂无配置。点击左上角「＋」新建，或点击「识别项目入口」自动扫描。";
    tree.append(empty);
    return;
  }

  for (const [groupName, items] of groupConfigs(filtered)) {
    const isCollapsed = !q && collapsedGroups.has(groupName);
    const gh = document.createElement("button");
    gh.type = "button";
    gh.className = "tree-group";
    gh.textContent = `${isCollapsed ? "▸" : "▾"} ${groupName} (${items.length})`;
    gh.addEventListener("click", () => {
      if (collapsedGroups.has(groupName)) collapsedGroups.delete(groupName);
      else collapsedGroups.add(groupName);
      renderTree();
    });
    tree.append(gh);
    if (isCollapsed) continue;
    for (const c of items) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "tree-item" + (c.id === state.selected ? " selected" : "");
      row.append(makeBadge(c, runningSet.has(c.id)));
      const nm = document.createElement("span");
      nm.className = "tree-name";
      nm.textContent = c.name;
      const sub = document.createElement("span");
      sub.className = "tree-sub";
      sub.textContent = c.mainClass
        ? c.mainClass.split(".").pop()
        : c.bin || c.entry || "";
      row.append(nm, sub);
      row.addEventListener("click", () => {
        selectConfig(c.id);
      });
      tree.append(row);
    }
  }
}

function createFromTemplate(tpl) {
  show({
    id: "",
    name: tpl.name,
    kind: tpl.kind,
    framework: tpl.framework || "",
    root: state.roots[0] || "",
    cwd: ".",
    entry: tpl.entry || "",
    args: "",
    vmArgs: "",
    env: {},
    mainClass: tpl.mainClass || "",
    command: tpl.command || "",
    goKind: tpl.goKind || "DIRECTORY",
    packageManager: tpl.packageManager || "npm",
  });
  dirty = true;
  $("name").focus();
  $("name").select();
}

function renderAddMenu() {
  const menu = $("addMenu");
  menu.replaceChildren();
  const title = document.createElement("div");
  title.className = "menu-section";
  title.textContent = "添加新配置";
  menu.append(title);
  for (const tpl of TEMPLATES) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "menu-item";
    btn.append(makeBadge(tpl));
    const span = document.createElement("span");
    span.textContent = tpl.label;
    btn.append(span);
    btn.addEventListener("click", () => {
      closeMenus();
      createFromTemplate(tpl);
    });
    menu.append(btn);
  }
}

function renderModifyMenu() {
  const menu = $("modifyMenu");
  menu.replaceChildren();
  const items = [
    {
      label: "允许多个实例 (Allow multiple instances)",
      checked: allowParallel,
      toggle: () => {
        allowParallel = !allowParallel;
        dirty = true;
        updateFieldVisibility();
      },
    },
    {
      label: ".env 环境变量文件",
      checked: showEnvFiles,
      toggle: () => {
        showEnvFiles = !showEnvFiles;
        if (!showEnvFiles) $("envFiles").value = "";
        dirty = true;
        updateFieldVisibility();
      },
    },
    {
      label: "高级调试配置 (JSON 覆盖)",
      checked: showDebugJson,
      toggle: () => {
        showDebugJson = !showDebugJson;
        if (!showDebugJson) $("debugOptions").value = "";
        dirty = true;
        updateFieldVisibility();
      },
    },
  ];
  for (const item of items) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "menu-item";
    const check = document.createElement("span");
    check.className = "menu-check";
    check.textContent = item.checked ? "✓" : "";
    const label = document.createElement("span");
    label.textContent = item.label;
    btn.append(check, label);
    btn.addEventListener("click", () => {
      item.toggle();
      renderModifyMenu();
    });
    menu.append(btn);
  }
}

window.addEventListener("message", ({ data }) => {
  if (data.type === "toolchains") {
    toolchainsLoading = data.loading;
    if (data.items) toolchains = data.items;
    if (data.javaProjects) javaProjects = data.javaProjects;
    if (data.projectSdks) projectSdks = data.projectSdks;
    renderToolchains();
    return;
  }
  if (data.type === "toolchainAdded") {
    if (runtimeKind($("kind").value) === data.kind) {
      renderToolchains(data.kind === "java" ? javaSdkValue(data.path) : data.path);
      $("toolchainCustomPath").value = "";
      dirty = true;
    }
    return;
  }
  if (data.type === "error") {
    setError(data.message);
    return;
  }
  if (data.type !== "state") return;
  state = data;
  const editedRoot = $("root").value;
  $("root").replaceChildren(
    ...data.roots.map((root) => {
      const o = document.createElement("option");
      o.value = root;
      o.textContent = root;
      return o;
    }),
  );
  if (dirty && editedRoot) $("root").value = editedRoot;
  renderTopWidget();
  renderTree();
  if (!dirty || data.force) {
    show(data.configs.find((c) => c.id === data.selected));
  }
  if (data.warnings?.length) setError(data.warnings.join("\n"));
});

// Event listeners
$("chooserBtn").addEventListener("click", (e) => {
  e.stopPropagation();
  const open = $("chooserMenu").classList.contains("hidden");
  closeMenus();
  if (open) {
    renderChooserMenu();
    $("chooserMenu").classList.remove("hidden");
  }
});

$("addBtn").addEventListener("click", (e) => {
  e.stopPropagation();
  const open = $("addMenu").classList.contains("hidden");
  closeMenus();
  if (open) {
    renderAddMenu();
    $("addMenu").classList.remove("hidden");
  }
});

$("delBtn").addEventListener("click", () => {
  if (!current?.id) return;
  dirty = false;
  vscode.postMessage({ type: "delete", id: current.id });
});

$("dupBtn").addEventListener("click", () => {
  if (!current) return;
  const copy = { ...read(), id: "", configKey: undefined, source: undefined, name: `${$("name").value} (副本)` };
  show(copy);
  dirty = true;
  $("name").focus();
  $("name").select();
});

$("modifyBtn").addEventListener("click", (e) => {
  e.stopPropagation();
  const open = $("modifyMenu").classList.contains("hidden");
  closeMenus();
  if (open) {
    renderModifyMenu();
    $("modifyMenu").classList.remove("hidden");
  }
});

document.addEventListener("click", (e) => {
  if (
    !e.target.closest(".chooser-wrap") &&
    !e.target.closest(".sidebar-toolbar") &&
    !e.target.closest(".modify-wrap")
  ) {
    closeMenus();
  }
});

let filterTimer = 0;
$("filterInput").addEventListener("input", () => {
  if (filterTimer) clearTimeout(filterTimer);
  filterTimer = setTimeout(() => {
    filterTimer = 0;
    renderTree();
  }, 100);
});
$("kind").addEventListener("change", () => {
  dirty = true;
  $("toolchainPath").value = "";
  updateFieldVisibility();
});
$("refreshToolchains").addEventListener("click", () => vscode.postMessage({ type: "refreshToolchains" }));
$("addToolchain").addEventListener("click", () => {
  setError("");
  vscode.postMessage({ type: "addToolchain", kind: $("kind").value, path: $("toolchainCustomPath").value });
});
$("toolchainPath").addEventListener("change", () => { dirty = true; renderToolchains(); });
let moduleTimer = 0;
$("module").addEventListener("input", () => {
  if (moduleTimer) clearTimeout(moduleTimer);
  moduleTimer = setTimeout(() => {
    moduleTimer = 0;
    renderToolchains();
  }, 120);
});
$("root").addEventListener("change", () => renderToolchains());
$("framework").addEventListener("change", () => {
  dirty = true;
  updateFieldVisibility();
});
$("form").addEventListener("input", () => (dirty = true));
$("addEnvBtn").addEventListener("click", () => {
  addEnvRow("", "");
  dirty = true;
});
$("envQuick").addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  e.preventDefault();
  const raw = $("envQuick").value.trim();
  if (!raw) return;
  const existing = readEnvTable();
  for (const part of raw.split(/[;\n]+/)) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) existing[k] = v;
  }
  renderEnvTable(existing);
  $("envQuick").value = "";
  dirty = true;
});

$("saveBtn").addEventListener("click", () => send("save"));
$("form").addEventListener("submit", (e) => {
  e.preventDefault();
  send("save");
});
$("topRun").addEventListener("click", () => send("run"));
$("footerRun").addEventListener("click", () => send("run"));
$("topDebug").addEventListener("click", () => send("debug"));
$("footerDebug").addEventListener("click", () => send("debug"));
$("topRerun").addEventListener("click", () => send("rerun"));
$("topStop").addEventListener("click", () => vscode.postMessage({ type: "stop" }));
$("footerStop").addEventListener("click", () => vscode.postMessage({ type: "stop" }));
$("topDiscover").addEventListener("click", () => vscode.postMessage({ type: "discover" }));

vscode.postMessage({ type: "ready" });
