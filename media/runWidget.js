const vscode = acquireVsCodeApi();
const $ = (id) => document.getElementById(id);
const icons = {
  build: '<svg viewBox="0 0 20 20"><path d="M12.2 3a1.3 1.3 0 0 0-1.8 0L7.8 5.6a1.3 1.3 0 0 0 0 1.8l.8.8-5.4 5.4a1.4 1.4 0 1 0 2 2l5.4-5.4.8.8a1.3 1.3 0 0 0 1.8 0l2.6-2.6a1.3 1.3 0 0 0 0-1.8l-.9-.9 1-1a.8.8 0 0 0 0-1.1l-.8-.8a.8.8 0 0 0-1.1 0l-1 1-.8-.8Z"/></svg>',
  run: '<svg viewBox="0 0 20 20"><path d="M5 3 17 10 5 17Z"/></svg>',
  debug: '<svg viewBox="0 0 20 20"><path d="M7 6V5a3 3 0 0 1 6 0v1M4 10H1m18 0h-3M4 7 2 5m14 2 2-2M4 14l-2 2m14-2 2 2"/><rect x="5" y="6" width="10" height="11" rx="5"/><path d="M10 7v9"/></svg>',
  rerun: '<svg viewBox="0 0 20 20"><path d="M16 8a6.5 6.5 0 1 0-.5 6M16 3v5h-5"/></svg>',
  edit: '⋮',
  stop: '<svg viewBox="0 0 20 20"><rect x="4" y="4" width="12" height="12" rx="1" fill="currentColor" stroke="none"/></svg>',
};
let state = { configs: [], selected: "__file", runningIds: [], parallelIds: [] };
let lastRunIcon = "";
// Static toolbar icons initialized once instead of re-parsing SVG on every state update.
$("build").innerHTML = icons.build;
$("debug").innerHTML = icons.debug;
$("stop").innerHTML = icons.stop;
function action(id, name) {
  $("menu").classList.add("hidden");
  $("chooser").setAttribute("aria-expanded", "false");
  $("error").textContent = "";
  vscode.postMessage({ type: "action", id, action: name });
}
function button(title, callback, icon) {
  const b = document.createElement("button");
  b.type = "button";
  b.title = title;
  b.setAttribute("aria-label", title);
  if (icon) b.innerHTML = icon;
  else b.textContent = title;
  b.addEventListener("click", callback);
  return b;
}
function renderMenu() {
  const menu = $("menu");
  menu.replaceChildren();
  for (const c of [...state.configs, { id: "__file", name: "当前文件" }]) {
    const row = document.createElement("div");
    row.className = "row" + (c.id === state.selected ? " active" : "");
    const choose = button(c.name, () => action(c.id, "select"));
    choose.className = "select";
    if (state.runningIds.includes(c.id)) choose.textContent = "● " + c.name;
    row.append(choose);
    for (const name of ["run", "debug", ...(state.runningIds.includes(c.id) ? ["stop"] : []), "edit"]) {
      const b = button(({ run: "运行", debug: "调试", stop: "终止进程", edit: "编辑配置" })[name] + " " + c.name, () => action(c.id, name), icons[name]);
      b.className = "action" + (name === "stop" ? " red" : name !== "edit" ? " green" : "");
      row.append(b);
    }
    menu.append(row);
  }
  const sep = document.createElement("div");
  sep.className = "sep";
  menu.append(sep);
  for (const [title, type] of [
    ["编译项目", "build"],
    ["加载 / 同步依赖", "sync"],
    ["打开构建与依赖窗口…", "openBuild"],
    ["编辑配置…", "open"],
    ["识别项目入口…", "discover"],
  ]) {
    const b = button(title, () => { menu.classList.add("hidden"); vscode.postMessage({ type }); });
    b.className = "full";
    menu.append(b);
  }
}
function render() {
  const selected = state.configs.find((c) => c.id === state.selected);
  $("name").textContent = selected?.name || "当前文件";
  $("icon").textContent = state.runningIds.includes(state.selected) ? "●" : "◉";
  const rerun = state.runningIds.includes(state.selected) && !state.parallelIds.includes(state.selected);
  const nextRunIcon = rerun ? "rerun" : "run";
  if (nextRunIcon !== lastRunIcon) {
    lastRunIcon = nextRunIcon;
    $("run").innerHTML = icons[nextRunIcon];
  }
  $("run").title = rerun ? "重新运行" : "运行";
  $("run").setAttribute("aria-label", $("run").title);
  $("stop").disabled = !state.runningCount;
  $("stop").title = !state.runningCount ? "停止 / 终止进程（暂无运行进程）" : state.stopTarget ? `终止 ${state.stopTarget} 的进程` : "终止所有运行中的进程";
  $("stop").setAttribute("aria-label", $("stop").title);
  if (!$("menu").classList.contains("hidden")) {
    renderMenu();
  }
}
$("build").addEventListener("click", () => {
  $("error").textContent = "";
  vscode.postMessage({ type: "build" });
});
$("chooser").addEventListener("click", () => {
  const hidden = $("menu").classList.toggle("hidden");
  $("chooser").setAttribute("aria-expanded", String(!hidden));
  if (!hidden) renderMenu();
});
$("run").addEventListener("click", () => action(state.selected, state.runningIds.includes(state.selected) && !state.parallelIds.includes(state.selected) ? "rerun" : "run"));
$("debug").addEventListener("click", () => action(state.selected, "debug"));
$("stop").addEventListener("click", () => vscode.postMessage({ type: "stop" }));
$("more").addEventListener("click", () => vscode.postMessage({ type: "open" }));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { $("menu").classList.add("hidden"); $("chooser").setAttribute("aria-expanded", "false"); $("chooser").focus(); }
});
window.addEventListener("message", ({ data }) => {
  if (data.type === "state") { state = data; render(); }
  if (data.type === "error") $("error").textContent = data.message;
});
vscode.postMessage({ type: "ready" });
