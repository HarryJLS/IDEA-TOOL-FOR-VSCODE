import type {
  BranchAction,
  BranchRef,
  FileNode,
  FilterScope,
  FromWebview,
  GitCommand,
  GraphInfo,
  LogFilter,
  LogRow,
  ToWebview,
} from '../types';
import { isFilterScope, normalizeFilter, sameFilter } from '../git/logFilter';
import { clamp, copyText, esc, escAttr, highlight, must } from './domUtils';
import { branchIcon, fileIcon, folderIconPair } from './icons';
import { createRefIndex, refPresentationFromIndex, type RefIndex } from './refPresentation';

declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
};

const vscode = acquireVsCodeApi();

/** 与扩展端 GRAPH_COLOR_COUNT 保持一致 */
const PALETTE = [
  '#4f9cf0',
  '#4cbb6c',
  '#d9a03c',
  '#b07cf0',
  '#ef6a7a',
  '#42c8d6',
  '#c8cf52',
  '#ec8f5a',
];

/** 行高必须与 CSS 的 --row-h 一致 */
const ROW_H = 28;
const LANE_W = 14;
/** 最多渲染的 lane 数，超出部分折叠到最后一列，防止深历史把内容区挤没 */
const MAX_LANES = 10;
/** 可视区上下各多渲染的行数，减少快速滚动时的白屏 */
const BUFFER = 8;
/** 输入停顿多久后才发起检索：检索要扫描整条历史，等用户停手再查，避免每敲一个字符查一次 */
const FILTER_DEBOUNCE_MS = 300;

// ---------- DOM 引用 ----------
const logViewport = must<HTMLDivElement>('log-viewport');
const logRowsEl = must<HTMLDivElement>('log-rows');
const logSpacer = must<HTMLDivElement>('log-spacer');
const logEmptyEl = must<HTMLDivElement>('log-empty');
const branchTreeEl = must<HTMLDivElement>('branch-tree');
const fileTreeEl = must<HTMLDivElement>('file-tree');
const commitSummaryEl = must<HTMLSpanElement>('commit-summary');
const logTitleEl = must<HTMLSpanElement>('log-title');
const statusEl = must<HTMLSpanElement>('status');
const filterInput = must<HTMLInputElement>('filter-input');
const filterScope = must<HTMLSelectElement>('filter-scope');
const filterClear = must<HTMLButtonElement>('filter-clear');

// ---------- 状态 ----------
let branches: BranchRef[] = [];
let refIndex: RefIndex = createRefIndex([]);
let currentRef = '';
/** 仓库名，用作右侧文件树的根节点标题 */
let repoName = '';
let rows: LogRow[] = [];
let selectedHash = '';
let selectedRow: LogRow | null = null;
let selectedFilePath = '';
let hasMore = false;
let loadingMore = false;
/** 行内容版本号：切换分支/重置列表时递增，强制虚拟列表刷新缓存 */
let rowVersion = 0;
/** 当前列表实际生效的检索条件，以扩展端最近一次重置消息为准 */
let activeFilter: LogFilter | null = null;
/** 前端最近一次向扩展端请求过（或被扩展端告知过）的检索条件，用来判断条件是否真的变了 */
let requestedFilter: LogFilter | null = null;
/** 当前列表内容是否对应一次已完成的加载；加载在途时不显示「没有匹配的提交」，避免把加载中误报成无结果 */
let listSettled = true;
/** 输入防抖计时器；有计时器说明用户还在输入 */
let filterTimer: ReturnType<typeof setTimeout> | undefined;
/** 输入法组字中：组字期间的中间内容不是用户想检索的词 */
let filterComposing = false;

/** 日期格式化缓存，避免滚动虚拟列表时反复构造 Date 对象 */
const dateCache = new Map<string, string>();

/** 虚拟列表复用的 DOM 池：按行号索引活跃节点，滚动时只回收离屏节点并填充新进入视口的行 */
const mountedRows = new Map<number, HTMLDivElement>();
const freeRowEls: HTMLDivElement[] = [];
let renderedRowVersion = -1;

// ---------- 启动 ----------
setupSplitters();
setupFilter();
must<HTMLButtonElement>('refresh').addEventListener('click', () => post({ type: 'refresh' }));

// 左侧工具栏：刷新 / fetch / pull / push
document.querySelectorAll<HTMLElement>('[data-git]').forEach((btn) => {
  btn.addEventListener('click', () => {
    post({ type: 'gitCommand', command: btn.dataset.git as GitCommand });
  });
});

post({ type: 'ready' });

// ========== 消息处理 ==========

window.addEventListener('message', (ev: MessageEvent) => {
  const msg = ev.data as ToWebview;

  switch (msg.type) {
    case 'init':
      branches = msg.branches;
      refIndex = createRefIndex(branches);
      currentRef = msg.currentRef;
      repoName = msg.repoName;
      logTitleEl.textContent = refLabel(msg.currentRef);
      renderBranches();
      break;

    case 'commits': {
      // 切换分支或改检索条件前发出的分页请求可能后到达，直接丢弃，否则会把旧数据拼进新列表
      if (!msg.reset && (msg.ref !== currentRef || !sameFilter(msg.filter, activeFilter))) break;

      if (msg.reset) {
        currentRef = msg.ref;
        rows = msg.rows;
        selectedHash = '';
        selectedRow = null;
        selectedFilePath = '';
        rowVersion++;
        logViewport.scrollTop = 0;
        fileTreeEl.innerHTML = '';
        commitSummaryEl.textContent = '未选择提交';
        logTitleEl.textContent = refLabel(msg.ref);
        updateActiveBranchRow();
        // 结果已到达，空态提示可以据此显示
        listSettled = true;
        // 列表换了，同步检索条件（扩展端可能代为清除了检索）；漏带字段时按不检索处理
        adoptFilter(msg.filter ?? null);
      } else {
        rows.push(...msg.rows);
      }

      hasMore = msg.hasMore;
      loadingMore = false;
      layoutRows();
      maybeLoadMore();
      break;
    }

    case 'files':
      if (msg.hash === selectedHash) renderFiles(msg);
      break;

    case 'revealCommit': {
      const index = rows.findIndex((row) => row.hash === msg.hash);
      if (index < 0) break;
      selectCommit(rows[index], msg.file);
      logViewport.scrollTop = Math.max(0, index * ROW_H - logViewport.clientHeight / 2 + ROW_H / 2);
      layoutRows();
      break;
    }

    case 'selectFile': {
      if (msg.hash !== selectedHash) break;
      const changed = selectedFilePath !== msg.file;
      selectedFilePath = msg.file;
      if (changed || !fileTreeEl.querySelector('.ft-file.selected')) {
        highlightSelectedFile();
      }
      break;
    }

    case 'loading':
      setStatus(msg.on ? '加载中…' : '');
      break;

    case 'error':
      setStatus(msg.message);
      // 刚发出的检索可能因此失败：把已请求条件回退为列表实际生效的条件，用户可以原样重试
      requestedFilter = activeFilter;
      break;
  }
});

// ========== 虚拟滚动 ==========

let scrollTicking = false;

logViewport.addEventListener(
  'scroll',
  () => {
    if (scrollTicking) return;
    scrollTicking = true;
    requestAnimationFrame(() => {
      scrollTicking = false;
      layoutRows();
      maybeLoadMore();
    });
  },
  { passive: true },
);

// 窗口尺寸变化时只需要重算可见区间，不重建数据
new ResizeObserver(() => layoutRows()).observe(logViewport);

function releaseAllRows(): void {
  for (const el of mountedRows.values()) {
    el.style.display = 'none';
    freeRowEls.push(el);
  }
  mountedRows.clear();
}

/**
 * 只渲染可视区内的行。
 * 这是低内存的核心：无论仓库有多少提交，DOM 节点数恒定在「一屏 + 缓冲区」。
 */
function layoutRows(): void {
  const total = rows.length;
  logSpacer.style.height = `${total * ROW_H}px`;

  // 检索确实无结果时给出提示；加载在途（切分支、改条件）时列表为空是正常的，不提示
  logEmptyEl.hidden = !(total === 0 && activeFilter && listSettled);

  if (renderedRowVersion !== rowVersion) {
    releaseAllRows();
    renderedRowVersion = rowVersion;
  }

  if (total === 0) {
    releaseAllRows();
    return;
  }

  const scrollTop = logViewport.scrollTop;
  const height = logViewport.clientHeight || 400;
  const start = Math.max(0, Math.floor(scrollTop / ROW_H) - BUFFER);
  const end = Math.min(total, Math.ceil((scrollTop + height) / ROW_H) + BUFFER);

  // 先回收滚出视口的行节点，保留仍在视口内的原节点不重绘
  for (const [idx, el] of mountedRows) {
    if (idx < start || idx >= end) {
      el.style.display = 'none';
      mountedRows.delete(idx);
      freeRowEls.push(el);
    }
  }

  for (let idx = start; idx < end; idx++) {
    const existing = mountedRows.get(idx);
    if (existing) {
      const isSelected = rows[idx].hash === selectedHash;
      existing.classList.toggle('selected', isSelected);
      existing.setAttribute('aria-selected', String(isSelected));
      continue;
    }

    let el = freeRowEls.pop();
    if (!el) {
      el = document.createElement('div');
      el.className = 'row';
      logRowsEl.appendChild(el);
    }
    el.style.display = '';
    el.style.transform = `translateY(${idx * ROW_H}px)`;
    el.dataset.index = String(idx);
    fillRow(el, rows[idx]);
    mountedRows.set(idx, el);
  }
}

function fillRow(el: HTMLDivElement, row: LogRow): void {
  el.classList.toggle('selected', row.hash === selectedHash);
  // 根据父提交识别合并，避免普通提交的说明含有 Merge 时被误判；复用行时也同步清除。
  el.classList.toggle('merge', row.parents.length > 1);
  el.setAttribute('aria-selected', String(row.hash === selectedHash));
  // 检索词只用于高亮命中片段，内容本身仍要转义
  const query = activeFilter?.query ?? '';
  // 命中位置不在展示字段上时（提交正文、提交人邮箱）加一个轻量标记，说明这一行为什么被检索出来
  const bodyHit = row.matchedIn === 'body' ? '<span class="hit-note" title="检索词出现在提交正文">正文</span>' : '';
  const emailHit = row.matchedIn === 'email' ? '<span class="hit-note" title="检索词出现在提交人邮箱">邮箱</span>' : '';
  el.innerHTML =
    `<span class="graph">${graphSvg(row.graph)}</span>` +
    `<span class="msg">${refChips(row.refs)}<span class="subject">${highlight(row.subject, query)}</span>${bodyHit}</span>` +
    `<span class="author">${highlight(row.author, query)}${emailHit}</span>` +
    `<span class="date">${fmtDate(row.date)}</span>`;
}

/** 把一行的 lane 数据渲染成 SVG 折线 + 节点圆点 */
function graphSvg(graph: GraphInfo): string {
  const used = Math.min(graph.laneCount, MAX_LANES);
  const width = used * LANE_W + 4;
  const mid = ROW_H / 2;
  const cx = (lane: number): number => Math.min(lane, MAX_LANES - 1) * LANE_W + LANE_W / 2 + 2;

  let paths = '';
  for (const line of graph.lines) {
    const x1 = cx(line.lane);
    const x2 = cx(line.toLane);
    const y1 = line.fromY === 0 ? 0 : mid;
    const y2 = line.toY === 1 ? ROW_H : mid;
    const color = PALETTE[line.color % PALETTE.length];

    if (x1 === x2) {
      paths += `<path d="M${x1},${y1}V${y2}" stroke="${color}"/>`;
    } else {
      // 两段控制点相同的三次贝塞尔，形成平滑的圆角拐弯
      const my = (y1 + y2) / 2;
      paths += `<path d="M${x1},${y1}C${x1},${my} ${x2},${my} ${x2},${y2}" stroke="${color}"/>`;
    }
  }

  const node = `<circle cx="${cx(graph.nodeLane)}" cy="${mid}" r="3.8" fill="${PALETTE[graph.nodeColor % PALETTE.length]}"/>`;
  return `<svg width="${width}" height="${ROW_H}" viewBox="0 0 ${width} ${ROW_H}">${paths}${node}</svg>`;
}

// ========== 左侧分支树 ==========

function renderBranches(): void {
  const locals = branches.filter((b) => !b.isRemote);
  const remotes = branches.filter((b) => b.isRemote);
  const current = branches.find((b) => b.isCurrent);

  // 远程分支按 remote 名再分组，避免 origin / upstream 混在一起
  const remoteGroups = new Map<string, BranchRef[]>();
  for (const ref of remotes) {
    const remoteName = ref.name.split('/')[0];
    const list = remoteGroups.get(remoteName);
    if (list) list.push(ref);
    else remoteGroups.set(remoteName, [ref]);
  }

  const groupSummary = (label: string, count: number, kind: string): string => {
    const icons = folderIconPair(kind);
    return `<summary><span class="twist" aria-hidden="true"></span><span class="group-icon"><span class="ico-closed">${icons.closed}</span><span class="ico-open">${icons.open}</span></span><span class="group-label">${esc(label)}</span><span class="group-count">${count}</span></summary>`;
  };
  let html = '';

  if (current) {
    html += `<details class="group" open>${groupSummary('HEAD · 当前分支', 1, 'src')}${branchRow(current)}</details>`;
  }

  if (locals.length > 0) {
    html += `<details class="group" open>${groupSummary('Local', locals.length, 'src')}${locals.map(branchRow).join('')}</details>`;
  }

  if (remoteGroups.size > 0) {
    html += `<details class="group" open>${groupSummary('Remote', remotes.length, 'api')}`;
    for (const [name, list] of remoteGroups) {
      html += `<details class="group sub" open>${groupSummary(name, list.length, 'api')}${list.map(branchRow).join('')}</details>`;
    }
    html += `</details>`;
  }

  branchTreeEl.innerHTML = html;
}

function branchRow(ref: BranchRef): string {
  const icon = branchIcon(ref.isCurrent);
  const cls = ['branch-row', ref.isRemote ? 'remote' : 'local', ref.isCurrent ? 'current' : '', ref.name === currentRef ? 'active' : '']
    .filter(Boolean)
    .join(' ');

  const track =
    ref.ahead || ref.behind
      ? `<span class="track">${ref.ahead ? `↑${ref.ahead}` : ''}${ref.behind ? ` ↓${ref.behind}` : ''}</span>`
      : '';

  return `<div class="${cls}" data-ref="${escAttr(ref.name)}" aria-selected="${ref.name === currentRef}" title="${escAttr(ref.name)}">
    <span class="bicon">${icon}</span><span class="bname">${esc(ref.name)}</span>${track}</div>`;
}

/** 增量更新左侧分支树的激活样式，避免切换分支时重建 DOM 导致手动折叠的分组弹开 */
function updateActiveBranchRow(): void {
  branchTreeEl.querySelectorAll<HTMLElement>('.branch-row').forEach((row) => {
    const active = row.dataset.ref === currentRef;
    row.classList.toggle('active', active);
    row.setAttribute('aria-selected', String(active));
  });
}

branchTreeEl.addEventListener('click', (ev) => {
  const el = (ev.target as HTMLElement).closest('[data-ref]') as HTMLElement | null;
  if (!el?.dataset.ref || el.dataset.ref === currentRef) return;

  currentRef = el.dataset.ref;
  rows = [];
  rowVersion++;
  // 新分支的结果到达前不显示空态提示
  listSettled = false;
  // 清空分页状态，否则空列表会让 maybeLoadMore 误判为"已到底"并立即请求下一页
  hasMore = false;
  loadingMore = false;
  selectedRow = null;
  selectedHash = '';
  selectedFilePath = '';
  fileTreeEl.innerHTML = '';
  commitSummaryEl.textContent = '未选择提交';
  logTitleEl.textContent = refLabel(currentRef);
  updateActiveBranchRow();
  layoutRows();
  post({ type: 'setRef', ref: currentRef });
});

// ========== 分支右键菜单 ==========

let contextMenu: HTMLDivElement | null = null;

branchTreeEl.addEventListener('contextmenu', (ev) => {
  const el = (ev.target as HTMLElement).closest('[data-ref]') as HTMLElement | null;
  const ref = el?.dataset.ref ? branches.find((b) => b.name === el.dataset.ref) : undefined;
  if (!ref) return;

  ev.preventDefault();
  showBranchMenu(ev.clientX, ev.clientY, ref);
});

// 点击空白、按 Esc、滚动都关闭菜单，避免菜单浮在错误位置
document.addEventListener('click', hideBranchMenu);
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') hideBranchMenu();
});
logViewport.addEventListener('scroll', hideBranchMenu, { passive: true });

function showBranchMenu(x: number, y: number, ref: BranchRef): void {
  hideBranchMenu();

  const currentName = branches.find((b) => b.isCurrent)?.name ?? '';
  type MenuAction = BranchAction | 'copy' | 'separator';
  const items: Array<{ label: string; action: MenuAction }> = [];

  // 第一组：检出 / 新建 / 合并到当前分支
  if (ref.isRemote) {
    items.push({ label: '检出为本地分支', action: 'checkout' });
  } else {
    items.push({ label: '检出', action: 'checkout' });
    items.push({ label: '从此分支新建分支', action: 'create' });
  }
  if (!ref.isCurrent && currentName) {
    items.push({ label: `Merge '${ref.name}' into '${currentName}'`, action: 'merge' });
  }

  // 第二组：同步
  items.push({ label: '', action: 'separator' });
  items.push({ label: 'Update', action: 'update' });
  items.push({ label: 'Push...', action: 'push' });

  // 第三组：分支维护
  if (!ref.isRemote) {
    items.push({ label: '', action: 'separator' });
    items.push({ label: '重命名', action: 'rename' });
    items.push({ label: '删除', action: 'delete' });
  }

  items.push({ label: '', action: 'separator' });
  items.push({ label: '复制分支名', action: 'copy' });

  const menu = document.createElement('div');
  menu.className = 'ctx-menu';

  for (const item of items) {
    if (item.action === 'separator') {
      const sep = document.createElement('div');
      sep.className = 'ctx-sep';
      menu.appendChild(sep);
      continue;
    }

    const row = document.createElement('div');
    row.className = 'ctx-item';
    if (item.action === 'delete') row.classList.add('danger');

    // 当前分支不能检出/删除/重命名到自己；Push 只能推当前分支；远程分支不能维护
    const disabled =
      (ref.isCurrent && (item.action === 'checkout' || item.action === 'rename' || item.action === 'delete')) ||
      (item.action === 'push' && (!ref.isCurrent || ref.isRemote));

    if (disabled) row.classList.add('disabled');
    row.textContent = item.label;

    // 提到闭包外并用局部常量，回调里才能保留 'separator' 已被排除后的类型收窄
    const action = item.action;
    row.addEventListener('click', () => {
      hideBranchMenu();
      if (action === 'copy') {
        copyText(ref.name);
      } else if (!disabled) {
        post({ type: 'branchAction', action, branch: ref.name });
      }
    });
    menu.appendChild(row);
  }

  document.body.appendChild(menu);
  contextMenu = menu;

  // 贴边时向内翻转，窄屏下保持 8px 最小边距不越出左/上界
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${clamp(x, 8, Math.max(8, window.innerWidth - rect.width - 8))}px`;
  menu.style.top = `${clamp(y, 8, Math.max(8, window.innerHeight - rect.height - 8))}px`;
}

function hideBranchMenu(): void {
  contextMenu?.remove();
  contextMenu = null;
}

// ========== 中间提交列表交互 ==========

logRowsEl.addEventListener('click', (ev) => {
  const el = (ev.target as HTMLElement).closest('.row') as HTMLElement | null;
  if (!el) return;

  const idx = Number(el.dataset.index);
  const row = rows[idx];
  if (row) selectCommit(row);
});

function selectCommit(row: LogRow, file = ''): void {
  selectedFilePath = file;
  if (selectedRow?.hash === row.hash) {
    highlightSelectedFile();
    return;
  }

  selectedRow = row;
  selectedHash = row.hash;
  // 仅更新可见池中的选中类，不递增 rowVersion，避免点击行时重绘整屏 SVG
  syncSelectedRowClasses();

  fileTreeEl.innerHTML = `<div class="empty">加载中…</div>`;
  commitSummaryEl.textContent = `${row.shortHash} · 加载中…`;
  post({ type: 'selectCommit', hash: row.hash, parents: row.parents });
}

function syncSelectedRowClasses(): void {
  for (const [idx, el] of mountedRows) {
    const isSelected = rows[idx]?.hash === selectedHash;
    el.classList.toggle('selected', isSelected);
    el.setAttribute('aria-selected', String(isSelected));
  }
}

function maybeLoadMore(): void {
  if (!hasMore || loadingMore || !currentRef) return;

  const bottom = rows.length * ROW_H;
  const viewBottom = logViewport.scrollTop + logViewport.clientHeight;
  // 距底部不足 15 行时预取下一页，滚动到底时数据已经就绪
  if (viewBottom > bottom - ROW_H * 15) {
    loadingMore = true;
    // 带上当前生效的检索条件，扩展端据此续取「检索结果」的下一页
    post({ type: 'loadMore', ref: currentRef, filter: activeFilter });
  }
}

// ========== 提交检索 ==========

function setupFilter(): void {
  // 输入即检索，但等用户停顿后再发；输入法组字期间只有中间内容，不触发检索
  filterInput.addEventListener('input', () => {
    syncFilterUi();
    if (!filterComposing) scheduleFilter();
  });
  filterInput.addEventListener('compositionstart', () => {
    filterComposing = true;
    cancelScheduledFilter();
  });
  filterInput.addEventListener('compositionend', () => {
    filterComposing = false;
    syncFilterUi();
    scheduleFilter();
  });
  filterInput.addEventListener('keydown', (ev) => {
    // 回车确认候选字属于组字过程，不能当成提交检索
    if (ev.isComposing || ev.keyCode === 229) return;
    if (ev.key === 'Enter') {
      // 回车不等防抖，立即按当前输入检索
      requestFilter();
    } else if (ev.key === 'Escape' && filterInput.value) {
      // Esc 清空检索并立即恢复完整历史
      filterInput.value = '';
      syncFilterUi();
      requestFilter();
    }
  });
  filterScope.addEventListener('change', () => {
    syncFilterUi();
    // 换范围后同一检索词的结果不同，立即重新检索
    requestFilter();
  });
  filterClear.addEventListener('click', () => {
    filterInput.value = '';
    syncFilterUi();
    // 清空后立即恢复完整历史，并把焦点留在检索框里方便继续输入
    requestFilter();
    filterInput.focus();
  });
  syncFilterUi();
}

/** 安排一次延迟检索；连续输入会不断重置计时，只有停手后的那次才会真正发出 */
function scheduleFilter(): void {
  cancelScheduledFilter();
  filterTimer = setTimeout(requestFilter, FILTER_DEBOUNCE_MS);
}

function cancelScheduledFilter(): void {
  if (filterTimer === undefined) return;
  clearTimeout(filterTimer);
  filterTimer = undefined;
}

/**
 * 把检索框里的内容作为检索条件发给扩展端。
 * 条件与上次请求一致时不重复请求：检索要扫描整条历史，重复请求没有意义。
 */
function requestFilter(): void {
  cancelScheduledFilter();
  // 规整检索词（去空白、空串视为取消检索）
  const filter = normalizeFilter(filterInput.value, currentScope());
  if (sameFilter(filter, requestedFilter)) return;
  requestedFilter = filter;
  // 结果到达前不显示空态提示
  listSettled = false;
  // 取消检索时也带上范围下拉框的当前值，请求内容与界面上看到的一致
  post({ type: 'setFilter', query: filter?.query ?? '', scope: currentScope() });
}

/** 以扩展端重置消息里的检索条件为准，同步列表状态与检索框 */
function adoptFilter(filter: LogFilter | null): void {
  // 与前端已知条件一致，说明就是自己请求的那次，输入框里可能已有用户更新的输入，不动它
  const changed = !sameFilter(filter, requestedFilter);
  activeFilter = filter;
  requestedFilter = filter;
  // 扩展端自行改了条件（定位提交时清除了检索），或页面重建后恢复条件：回填检索框；
  // 用户还在输入时不覆盖他的输入
  if (!changed || filterTimer !== undefined || filterComposing) return;
  filterInput.value = filter?.query ?? '';
  if (filter) filterScope.value = filter.scope;
  syncFilterUi();
}

/** 让检索框的外观与内容保持一致：占位文案随范围变化，清除按钮只在有内容时出现 */
function syncFilterUi(): void {
  filterInput.placeholder = currentScope() === 'author' ? '搜索提交人' : '搜索提交信息';
  filterInput.parentElement?.classList.toggle('has-value', filterInput.value.length > 0);
}

/** 检索范围下拉框的当前值；下拉框只提供这两个选项，其他值一律按提交信息处理 */
function currentScope(): FilterScope {
  return isFilterScope(filterScope.value) ? filterScope.value : 'message';
}

// ========== 右侧文件树 ==========

function renderFiles(msg: Extract<ToWebview, { type: 'files' }>): void {
  commitSummaryEl.textContent = `${msg.hash.slice(0, 7)} · ${msg.fileCount} 个文件变更`;

  if (msg.fileCount === 0) {
    fileTreeEl.innerHTML = `<div class="empty">该提交没有文件变更</div>`;
    return;
  }

  // 仿 JetBrains：顶层是仓库根节点，下面逐级缩进并带引导线
  const rootIcons = folderIconPair(repoName || '仓库');
  const childrenHtml = msg.files.map((n) => renderNodeWithCount(n).html).join('');
  fileTreeEl.innerHTML = `<details class="ft-dir ft-root" open>
    <summary class="ft-row">
      <span class="twist"></span>
      <span class="ft-icon"><span class="ico-closed">${rootIcons.closed}</span><span class="ico-open">${rootIcons.open}</span></span>
      <span class="fname">${esc(repoName || '仓库')}</span>
      <span class="muted">${msg.fileCount} 个文件</span>
    </summary>
    <div class="ft-children">${childrenHtml}</div>
  </details>`;
  highlightSelectedFile();
}

/** 只匹配完整路径，避免同名文件误选；定位时展开父目录并滚动到目标。 */
function highlightSelectedFile(): void {
  const prev = fileTreeEl.querySelector<HTMLElement>('.ft-file.selected');
  if (prev) {
    prev.classList.remove('selected');
    prev.setAttribute('aria-selected', 'false');
  }
  if (!selectedFilePath) return;

  let target: HTMLElement | undefined;
  const elements = fileTreeEl.querySelectorAll<HTMLElement>('.ft-file');
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    if (el.dataset.path === selectedFilePath) {
      target = el;
      break;
    }
    if (!target && el.dataset.old === selectedFilePath) {
      target = el;
    }
  }
  if (!target) return;
  target.classList.add('selected');
  target.setAttribute('aria-selected', 'true');
  for (let parent = target.parentElement; parent && parent !== fileTreeEl; parent = parent.parentElement) {
    if (parent instanceof HTMLDetailsElement) parent.open = true;
  }
  // 仅滚动文件树，避免 scrollIntoView 连带改变提交列表的位置。
  const treeRect = fileTreeEl.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  fileTreeEl.scrollTop += targetRect.top - treeRect.top - fileTreeEl.clientHeight / 2 + targetRect.height / 2;
}

/**
 * 单遍后序递归渲染节点并统计子文件数，复杂度 O(N)，避免对每层目录重复遍历子树。
 * 缩进由 .ft-children 的 margin + border-left 提供，形成 IDEA 那样的层级引导线。
 */
function renderNodeWithCount(node: FileNode): { html: string; count: number } {
  if (node.type === 'dir') {
    // 展开 / 折叠两套文件夹图标，由 CSS 根据 details[open] 切换
    const icons = folderIconPair(node.name);
    let count = 0;
    let childrenHtml = '';
    for (const child of node.children ?? []) {
      const res = renderNodeWithCount(child);
      count += res.count;
      childrenHtml += res.html;
    }
    return {
      count,
      html: `<details class="ft-dir" open>
      <summary class="ft-row">
        <span class="twist"></span>
        <span class="ft-icon"><span class="ico-closed">${icons.closed}</span><span class="ico-open">${icons.open}</span></span>
        <span class="fname" title="${escAttr(node.path)}">${esc(node.name)}</span>
        <span class="muted">${count} 个文件</span>
      </summary>
      <div class="ft-children">${childrenHtml}</div>
    </details>`,
    };
  }

  // 整行带上状态类，文件名按变更类型着色：修改蓝、新增绿、删除红
  return {
    count: 1,
    html: `<div class="ft-file s-${node.status ?? ''}" data-path="${escAttr(node.path)}" data-old="${escAttr(node.oldPath ?? '')}" title="${escAttr(node.path)}">
    <span class="status">${node.status ?? '·'}</span>
    <span class="ft-icon">${fileIcon(node.name)}</span>
    <span class="fname" title="${escAttr(node.path)}">${esc(node.name)}</span>
  </div>`,
  };
}

fileTreeEl.addEventListener('click', (ev) => {
  const el = (ev.target as HTMLElement).closest('.ft-file') as HTMLElement | null;
  if (!el?.dataset.path || !selectedRow) return;

  selectedFilePath = el.dataset.path;
  highlightSelectedFile();

  post({
    type: 'openDiff',
    hash: selectedRow.hash,
    parent: selectedRow.parents[0] ?? '',
    file: el.dataset.path,
    oldPath: el.dataset.old || undefined,
  });
});

// ========== 三栏宽度拖动 ==========

function setupSplitters(): void {
  const app = document.getElementById('app') as HTMLDivElement | null;
  if (!app) return;

  document.querySelectorAll<HTMLElement>('.splitter').forEach((splitter) => {
    splitter.addEventListener('mousedown', (ev) => {
      ev.preventDefault();

      const gutter = splitter.dataset.gutter;
      const startX = ev.clientX;
      // 左右两栏的宽度保存在 CSS 变量里，列模板始终由样式表决定：
      // 这样页面变窄时，样式表可以把三栏整体切换成纵向布局，不会被拖动留下的行内样式覆盖
      const styles = getComputedStyle(app);
      const startSidebar = parseFloat(styles.getPropertyValue('--sidebar-w')) || 240;
      const startDetails = parseFloat(styles.getPropertyValue('--details-w')) || 340;

      let rafId = 0;
      let latestClientX = startX;
      const applyWidth = (): void => {
        rafId = 0;
        const delta = latestClientX - startX;
        if (gutter === 'left') {
          app.style.setProperty('--sidebar-w', `${clamp(startSidebar + delta, 150, 520)}px`);
        } else {
          app.style.setProperty('--details-w', `${clamp(startDetails - delta, 220, 720)}px`);
        }
      };

      const onMove = (e: MouseEvent): void => {
        latestClientX = e.clientX;
        if (!rafId) rafId = requestAnimationFrame(applyWidth);
      };

      const onUp = (): void => {
        if (rafId) {
          cancelAnimationFrame(rafId);
          applyWidth();
        }
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        document.body.classList.remove('resizing');
      };

      document.body.classList.add('resizing');
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });
  });
}

// ========== 工具函数 ==========

function post(msg: FromWebview): void {
  vscode.postMessage(msg);
}

function setStatus(text: string): void {
  statusEl.textContent = text;
  statusEl.classList.toggle('visible', text.length > 0);
}

function refChips(refs: string[]): string {
  if (refs.length === 0) return '';

  return refs
    .map((ref) => {
      const { text, kind } = refPresentationFromIndex(ref, refIndex);
      return `<span class="chip ${kind}">${esc(text)}</span>`;
    })
    .join('');
}

function fmtDate(iso: string): string {
  const cached = dateCache.get(iso);
  if (cached !== undefined) return cached;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number): string => String(n).padStart(2, '0');
  const formatted = `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (dateCache.size > 2000) dateCache.clear();
  dateCache.set(iso, formatted);
  return formatted;
}

function refLabel(ref: string): string {
  return /^[\da-f]{40,64}$/.test(ref) ? `提交 ${ref.slice(0, 7)}` : ref;
}
