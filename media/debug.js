const vscode = acquireVsCodeApi();
const $ = (id) => document.getElementById(id);

let generation = 0;
let activeTab = "variables";
let consoleEntries = [];
let consoleDirty = false;
let lastThreadId = undefined;
let lastFrameId = undefined;
const pending = new Map();
const history = [];
const MAX_HISTORY = 100;
let historyIdx = -1;

function setTab(tab) {
  activeTab = tab;
  $("tabVariables").classList.toggle("active", tab === "variables");
  $("tabConsole").classList.toggle("active", tab === "console");
  $("viewVariables").classList.toggle("hidden", tab !== "variables");
  $("viewConsole").classList.toggle("hidden", tab !== "console");
  if (tab === "console") {
    if (consoleDirty) renderConsole();
    const out = $("consoleOutput");
    out.scrollTop = out.scrollHeight;
  }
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

function valueClass(v) {
  const t = (v.type || "").toLowerCase();
  const val = String(v.value ?? "");
  if (t.includes("string") || /^['"`]/.test(val)) return "t-str";
  if (t.includes("number") || t.includes("int") || t.includes("float") || /^-?\d+(\.\d+)?$/.test(val))
    return "t-num";
  if (t.includes("bool") || val === "true" || val === "false" || val === "null" || val === "undefined" || val === "None")
    return "t-bool";
  return "";
}

function renderVariables(items, container, removableWatch) {
  for (const v of items) {
    const row = document.createElement("div");
    row.className = "var-row";

    const key = document.createElement("span");
    key.className = "var-name";
    key.textContent = v.name;

    const eq = document.createElement("span");
    eq.className = "var-eq";
    eq.textContent = " = ";

    const val = document.createElement("span");
    val.className = "var-val " + valueClass(v);
    val.textContent = String(v.value ?? "");

    row.append(key);
    if (v.type) {
      const ty = document.createElement("span");
      ty.className = "var-type";
      ty.textContent = ` {${v.type}}`;
      row.append(ty);
    }
    row.append(eq, val);

    const actions = document.createElement("span");
    actions.className = "var-actions";
    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "var-mini";
    copyBtn.textContent = "复制";
    copyBtn.title = "复制值";
    copyBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      vscode.postMessage({ type: "copy", text: String(v.value ?? "") });
    });
    actions.append(copyBtn);

    if (removableWatch) {
      const rm = document.createElement("button");
      rm.type = "button";
      rm.className = "var-mini";
      rm.textContent = "×";
      rm.title = "移除监视";
      rm.addEventListener("click", (e) => {
        e.stopPropagation();
        vscode.postMessage({ type: "removeWatch", index: v.index });
      });
      actions.append(rm);
    } else if (v.evaluateName || v.name) {
      const watchBtn = document.createElement("button");
      watchBtn.type = "button";
      watchBtn.className = "var-mini";
      watchBtn.textContent = "+监视";
      watchBtn.title = "添加到监视";
      watchBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        vscode.postMessage({ type: "watch", expression: v.evaluateName || v.name });
      });
      actions.append(watchBtn);
    }
    row.append(actions);

    if (v.variablesReference > 0) {
      const details = document.createElement("details");
      const summary = document.createElement("summary");
      summary.append(row);
      const children = document.createElement("div");
      details.append(summary, children);
      details.addEventListener("toggle", () => {
        if (details.open && !details.dataset.loaded) {
          details.dataset.loaded = "true";
          const waiting = pending.get(v.variablesReference) || [];
          waiting.push(children);
          pending.set(v.variablesReference, waiting);
          vscode.postMessage({
            type: "variables",
            reference: v.variablesReference,
          });
        }
      });
      container.append(details);
    } else {
      container.append(row);
    }
  }
}

// Parse clickable file:line links inside console lines
const LINK_RE =
  /(?:File "([^"]+)", line (\d+))|((?:\/|[A-Za-z]:\\|\.\.?\/|[\w.-]+\/)[\w./\\-]+\.(?:java|go|rs|py|ts|tsx|js|jsx|mjs|cjs|vue):(\d+)(?::\d+)?)/g;

function buildConsoleLineNode(entry) {
  const div = document.createElement("div");
  div.className = `log-line log-${entry.category}`;
  const text = entry.text;
  let last = 0;
  LINK_RE.lastIndex = 0;
  let match;
  while ((match = LINK_RE.exec(text)) !== null) {
    if (match.index > last) {
      div.append(document.createTextNode(text.slice(last, match.index)));
    }
    const a = document.createElement("a");
    a.className = "log-link";
    a.textContent = match[0];
    const file = match[1] || match[3].replace(/:\d+(?::\d+)?$/, "");
    const line = Number(match[2] || match[4] || 1);
    a.addEventListener("click", (e) => {
      e.preventDefault();
      vscode.postMessage({ type: "openFile", file, line });
    });
    div.append(a);
    last = match.index + match[0].length;
  }
  if (last < text.length) {
    div.append(document.createTextNode(text.slice(last)));
  }
  return div;
}

const MAX_CONSOLE_DOM_LINES = 1000;

function trimConsoleDom(out) {
  while (out.childElementCount > MAX_CONSOLE_DOM_LINES && out.firstElementChild) {
    out.firstElementChild.remove();
  }
}

function renderConsole() {
  if (activeTab !== "console") {
    consoleDirty = true;
    return;
  }
  consoleDirty = false;
  const out = $("consoleOutput");
  const q = $("consoleFilter").value.trim().toLowerCase();
  const atBottom = out.scrollHeight - out.scrollTop - out.clientHeight < 40;
  out.replaceChildren();
  const items = q
    ? consoleEntries.filter((e) => e.text.toLowerCase().includes(q))
    : consoleEntries;
  const frag = document.createDocumentFragment();
  for (const e of items.slice(-MAX_CONSOLE_DOM_LINES)) {
    frag.append(buildConsoleLineNode(e));
  }
  out.append(frag);
  if (atBottom) out.scrollTop = out.scrollHeight;
}

function appendConsoleEntries(entries) {
  if (!entries || !entries.length) return;
  for (const entry of entries) {
    consoleEntries.push(entry);
  }
  if (consoleEntries.length > MAX_CONSOLE_DOM_LINES) {
    consoleEntries.splice(0, consoleEntries.length - MAX_CONSOLE_DOM_LINES);
  }
  if (activeTab !== "console") {
    consoleDirty = true;
    return;
  }
  const q = $("consoleFilter").value.trim().toLowerCase();
  const out = $("consoleOutput");
  const atBottom = out.scrollHeight - out.scrollTop - out.clientHeight < 40;
  const frag = document.createDocumentFragment();
  let added = 0;
  for (const entry of entries) {
    if (q && !entry.text.toLowerCase().includes(q)) continue;
    frag.append(buildConsoleLineNode(entry));
    added++;
  }
  if (!added) return;
  out.append(frag);
  trimConsoleDom(out);
  if (atBottom) out.scrollTop = out.scrollHeight;
}

function appendConsoleEntry(entry) {
  appendConsoleEntries([entry]);
}

function updateToolbarButtons(active, paused) {
  const needsSession = ["restart", "stop"];
  const needsPaused = ["continue", "next", "stepIn", "stepOut"];
  document.querySelectorAll("[data-action]").forEach((btn) => {
    const act = btn.dataset.action;
    if (needsSession.includes(act)) btn.disabled = !active;
    else if (needsPaused.includes(act)) btn.disabled = !active || !paused;
    else if (act === "pause") btn.disabled = !active || paused;
  });
}

window.addEventListener("message", ({ data: d }) => {
  if (d.type === "error") {
    setError(d.message);
    return;
  }
  if (d.type === "muted") {
    $("muteBtn").classList.toggle("pressed", !!d.muted);
    return;
  }
  if (d.type === "consoleAppend") {
    appendConsoleEntry(d.entry);
    return;
  }
  if (d.type === "consoleAppendBatch") {
    appendConsoleEntries(d.entries);
    return;
  }
  if (d.type === "evalResult") {
    const box = $("evalResult");
    box.replaceChildren();
    const h = document.createElement("div");
    h.className = "scope";
    h.textContent = "求值结果";
    box.append(h);
    renderVariables(
      [{ name: d.name, value: d.value, type: d.varType, variablesReference: d.variablesReference }],
      box,
      false,
    );
    return;
  }
  if (d.type === "variables") {
    if (d.generation !== generation) return;
    for (const el of pending.get(d.reference) || []) {
      el.replaceChildren();
      renderVariables(d.variables, el, false);
    }
    pending.delete(d.reference);
    return;
  }
  if (d.type !== "state") return;

  generation = d.generation;
  pending.clear();
  setError("");
  if (d.switchTab) setTab(d.switchTab);
  $("muteBtn").classList.toggle("pressed", !!d.muted);
  updateToolbarButtons(!!d.active, !!d.paused);

  const dot = $("statusDot");
  dot.className = "dot" + (d.paused ? " paused" : d.active ? " running" : "");
  $("status").textContent = d.active
    ? d.name + (d.paused ? " · 已暂停" : " · 运行中")
    : "未调试";

  // Console logs sync (only when host explicitly sends a full snapshot)
  if (Array.isArray(d.logs)) {
    consoleEntries = d.logs;
    renderConsole();
  }

  // Threads
  $("threads").replaceChildren(
    ...d.threads.map((t) => {
      const o = document.createElement("option");
      o.value = t.id;
      o.textContent = t.name;
      return o;
    }),
  );
  $("threads").disabled = !d.threads.length;
  if (d.threadId !== undefined) $("threads").value = d.threadId;

  // Clear stale evaluation results when resuming, terminating, or changing frame/thread
  if (!d.paused || d.threadId !== lastThreadId || d.frameId !== lastFrameId) {
    $("evalResult").replaceChildren();
  }
  lastThreadId = d.paused ? d.threadId : undefined;
  lastFrameId = d.paused ? d.frameId : undefined;

  // Frames
  $("frames").replaceChildren();
  for (const f of d.frames) {
    const b = document.createElement("button");
    b.type = "button";
    const srcPath = f.source?.path || "";
    const isLib =
      /node_modules|<node_internals>|\/lib\/|site-packages/.test(srcPath) ||
      f.presentationHint === "subtle";
    b.className =
      "frame" +
      (f.id === d.frameId ? " selected" : "") +
      (isLib ? " library" : "");
    const nm = document.createElement("span");
    nm.className = "frame-name";
    nm.textContent = f.name;
    b.append(nm);
    if (f.source?.name) {
      const fl = document.createElement("span");
      fl.className = "frame-file";
      fl.textContent = `${f.source.name}:${f.line}`;
      b.append(fl);
    }
    b.title = `${f.name} (${srcPath || f.source?.name || ""}:${f.line || ""})`;
    b.addEventListener("click", () =>
      vscode.postMessage({
        type: "frame",
        id: f.id,
        source: f.source?.path,
        line: f.line,
      }),
    );
    $("frames").append(b);
  }

  // Watches
  $("watches").replaceChildren();
  if (d.watches?.length) {
    const wh = document.createElement("div");
    wh.className = "scope";
    wh.textContent = "监视 (Watches)";
    $("watches").append(wh);
    renderVariables(d.watches, $("watches"), true);
  }

  // Variables
  $("variables").replaceChildren();
  if (d.message) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = d.message;
    $("variables").append(empty);
  }
  for (const s of d.scopes) {
    const heading = document.createElement("div");
    heading.className = "scope";
    heading.textContent = s.name;
    $("variables").append(heading);
    renderVariables(s.variables, $("variables"), false);
  }
});

// Tab switching
document.querySelectorAll("[data-tab]").forEach((btn) =>
  btn.addEventListener("click", () => setTab(btn.dataset.tab)),
);

// Split pane drag resize
(() => {
  const handle = $("splitHandle");
  const left = $("paneLeft");
  let rafId = 0;
  let latestX = 0;
  const apply = () => {
    rafId = 0;
    const pct = Math.min(65, Math.max(18, (latestX / window.innerWidth) * 100));
    left.style.width = `${pct}%`;
  };
  const onMove = (e) => {
    latestX = e.clientX;
    if (!rafId) rafId = requestAnimationFrame(apply);
  };
  const onUp = () => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      apply();
    }
    window.removeEventListener("mousemove", onMove);
    window.removeEventListener("mouseup", onUp);
  };
  handle.addEventListener("mousedown", (e) => {
    e.preventDefault();
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });
})();

function pushHistory(expr) {
  if (!expr) return;
  if (history[history.length - 1] !== expr) {
    history.push(expr);
    if (history.length > MAX_HISTORY) history.shift();
  }
  historyIdx = history.length;
}

function wireHistory(input) {
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowUp" && history.length) {
      e.preventDefault();
      historyIdx = Math.max(0, historyIdx - 1);
      input.value = history[historyIdx] || "";
    } else if (e.key === "ArrowDown" && history.length) {
      e.preventDefault();
      historyIdx = Math.min(history.length, historyIdx + 1);
      input.value = history[historyIdx] || "";
    }
  });
}
wireHistory($("expression"));
wireHistory($("replInput"));

$("threads").addEventListener("change", () =>
  vscode.postMessage({ type: "thread", id: $("threads").value }),
);
$("watchForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const expr = $("expression").value.trim();
  if (!expr) return;
  pushHistory(expr);
  vscode.postMessage({ type: "watch", expression: expr });
  $("expression").value = "";
});
$("evalOnceBtn").addEventListener("click", () => {
  const expr = $("expression").value.trim();
  if (!expr) return;
  pushHistory(expr);
  vscode.postMessage({ type: "evaluate", expression: expr, context: "watch" });
});
$("replForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const expr = $("replInput").value.trim();
  if (!expr) return;
  pushHistory(expr);
  vscode.postMessage({ type: "evaluate", expression: expr, context: "repl" });
  $("replInput").value = "";
});

let filterTimer = 0;
$("consoleFilter").addEventListener("input", () => {
  if (filterTimer) clearTimeout(filterTimer);
  filterTimer = setTimeout(() => {
    filterTimer = 0;
    renderConsole();
  }, 120);
});
$("wrapBtn").addEventListener("click", () => {
  $("consoleOutput").classList.toggle("wrap");
});
$("clearBtn").addEventListener("click", () => {
  consoleEntries = [];
  renderConsole();
  vscode.postMessage({ type: "clearConsole" });
});

document.querySelectorAll("[data-action]").forEach((b) =>
  b.addEventListener("click", () =>
    vscode.postMessage({ type: "action", action: b.dataset.action }),
  ),
);

vscode.postMessage({ type: "ready" });
