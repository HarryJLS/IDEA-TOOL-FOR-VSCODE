/**
 * 扩展端与 Webview 前端共享的数据契约。
 * 这里只放纯数据结构，避免把 Node / VS Code 类型带进渲染进程。
 */

/** 分支或引用条目（左侧分支树） */
export interface BranchRef {
  /** 展示用短名：master、origin/master */
  name: string;
  /** 完整 ref：refs/heads/master */
  fullName: string;
  hash: string;
  isRemote: boolean;
  isCurrent: boolean;
  /** 上游分支短名，无则空串 */
  upstream: string;
  /** 领先上游的提交数 */
  ahead: number;
  /** 落后上游的提交数 */
  behind: number;
}

/** 原始提交数据，来自 git log */
export interface Commit {
  hash: string;
  shortHash: string;
  parents: string[];
  author: string;
  email: string;
  /** ISO8601 时间串 */
  date: string;
  subject: string;
  /** %D 装饰解析结果，例如 ["HEAD -> master", "origin/master"] */
  refs: string[];
}

/** graph 线段：从 (lane, fromY) 连到 (toLane, toY) */
export interface GraphLine {
  lane: number;
  color: number;
  fromY: 0 | 0.5;
  toLane: number;
  toY: 0.5 | 1;
}

/** 单行 graph 描述 */
export interface GraphInfo {
  nodeLane: number;
  nodeColor: number;
  laneCount: number;
  lines: GraphLine[];
}

/** 检索命中位置不在列表展示的字段上时，用它说明命中在哪里：提交正文或提交人邮箱 */
export type MatchedIn = 'body' | 'email';

/** 提交列表的一行 = 提交数据 + graph 布局 */
export interface LogRow extends Commit {
  graph: GraphInfo;
  /** 仅在检索时出现：检索词不在标题 / 作者姓名上，命中在正文或邮箱 */
  matchedIn?: MatchedIn;
}

/** 提交列表的检索范围：提交信息或提交人 */
export type FilterScope = 'message' | 'author';

/** 提交列表的检索条件；null 表示展示完整历史 */
export interface LogFilter {
  /** 检索词，已去掉首尾空白 */
  query: string;
  scope: FilterScope;
}

/** 文件变更类型，对应 git diff-tree 的 --name-status 首字母 */
export type ChangeStatus = 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | 'U';

/** 右侧文件树节点 */
export interface FileNode {
  name: string;
  path: string;
  type: 'dir' | 'file';
  status?: ChangeStatus;
  /** 重命名/复制前的旧路径，用于 diff 左侧取正确快照 */
  oldPath?: string;
  children?: FileNode[];
}

/** 扩展 → Webview 的消息 */
export type ToWebview =
  | { type: 'init'; repoName: string; branches: BranchRef[]; currentRef: string }
  /** filter 是本批提交实际生效的检索条件，页面据此丢弃过期分页并回填检索框 */
  | { type: 'commits'; ref: string; rows: LogRow[]; hasMore: boolean; reset: boolean; filter: LogFilter | null }
  | { type: 'files'; hash: string; files: FileNode[]; fileCount: number }
  | { type: 'revealCommit'; hash: string; file?: string }
  | { type: 'selectFile'; hash: string; file: string }
  | { type: 'loading'; on: boolean }
  | { type: 'error'; message: string };

/** 左侧工具栏可执行的 Git 命令 */
export type GitCommand = 'refresh' | 'fetch' | 'pull' | 'push';

/** 分支上的右键操作 */
export type BranchAction =
  | 'checkout'
  | 'create'
  | 'delete'
  | 'rename'
  | 'merge'
  | 'update'
  | 'push';

/** Webview → 扩展的消息 */
export type FromWebview =
  | { type: 'ready' }
  | { type: 'setRef'; ref: string }
  | { type: 'setFilter'; query: string; scope: FilterScope }
  | { type: 'loadMore'; ref: string; filter: LogFilter | null }
  | { type: 'selectCommit'; hash: string; parents: string[] }
  | { type: 'openDiff'; hash: string; parent: string; file: string; oldPath?: string }
  | { type: 'refresh' }
  | { type: 'gitCommand'; command: GitCommand }
  | { type: 'branchAction'; action: BranchAction; branch: string };

// ==================== Commit 工具窗口共享契约 ====================

/** 工作区文件变更状态：在提交历史状态之外增加 ?（未跟踪） */
export type WorkingChangeStatus = ChangeStatus | '?';

/** 单条本地未提交文件记录 */
export interface WorkingFileChange {
  path: string;
  oldPath?: string;
  status: WorkingChangeStatus;
  /** true 表示未加入 Git 跟踪的文件（Unversioned Files） */
  unversioned: boolean;
  /** git status --porcelain 的原始两字符状态码 */
  xy: string;
  staged: boolean;
  unstaged: boolean;
}

/** 提交选项（对应 IDEA Commit 工具窗口底部齿轮弹层与 Amend 开关） */
export interface CommitOptions {
  amend: boolean;
  signoff: boolean;
  author: string;
  noVerify: boolean;
  push: boolean;
}

/** 提交消息历史条目 */
export interface CommitHistoryItem {
  hash: string;
  shortHash: string;
  subject: string;
  message: string;
  date: string;
}

/** 最近一次提交信息，供 Amend 自动填充与提示 */
export interface LastCommitInfo {
  hash: string;
  shortHash: string;
  subject: string;
  message: string;
}

/** 当前仓库摘要信息 */
export interface CommitRepoSummary {
  root: string;
  name: string;
  branch: string;
  upstream: string;
  ahead: number;
  behind: number;
  hasHead: boolean;
  isMerging: boolean;
}

/** Commit 视图双击文件的默认行为 */
export type CommitDoubleClickAction = 'diff' | 'source';

/** 提交所选更改的范围：整块、按行，或两者混合。 */
export type CommitSelectionScope = 'block' | 'lines' | 'mixed';

/** 文件在 Commit 视图 / IDEA 对比页中的勾选状态。 */
export type CommitCheckState = 'checked' | 'partial' | 'unchecked';

/** 按变更块序列化的对比页勾选：null 表示整块包含；数组为仅包含的修改后行号（空数组表示整块排除）。 */
export type SerializedChangeSelection = number[] | null;

/** 单文件勾选摘要，用于 Commit 视图显示部分勾选状态。 */
export interface CommitSelectionSummary {
  /** 至少包含一个变更的变更块数量 */
  blocks: number;
  /** 仅按行包含的修改后行数（整块包含的块不计入） */
  lines: number;
  scope: CommitSelectionScope | 'none';
}

/** 仅在存在按块 / 按行部分选择时缓存的内容，供 Commit 按钮按所选内容提交。 */
export interface CommitPartialRecord {
  selections: SerializedChangeSelection[];
  summary: CommitSelectionSummary;
  /** 仅应用所选代码块 / 行后的完整文件文本 */
  text: string;
}

/** 对比页初始化或外部同步时的单文件勾选状态。 */
export interface DiffCommitSelectionState {
  state: CommitCheckState;
  selections?: SerializedChangeSelection[];
}

/** 对比页 → Commit 视图的选择状态更新。 */
export interface DiffCommitSelectionUpdate {
  repoRoot: string;
  filePath: string;
  unversioned: boolean;
  state: CommitCheckState;
  selections?: SerializedChangeSelection[];
  summary?: CommitSelectionSummary;
  /** 仅 partial 时携带：按所选内容构造的完整文件文本 */
  text?: string;
}

/** Commit 视图持久化在扩展侧的轻状态（切换侧边栏不丢输入和勾选） */
export interface CommitViewPersistedState {
  message: string;
  amend: boolean;
  signoff: boolean;
  author: string;
  runHooks: boolean;
  clearAfterCommit: boolean;
  groupByDirectory: boolean;
  singleClickDiff: boolean;
  doubleClickAction: CommitDoubleClickAction;
  /** 已被用户明确取消勾选的 Changes 文件 */
  uncheckedChanges: string[];
  /** 已被用户明确勾选的 Unversioned 文件 */
  checkedUnversioned: string[];
}

/** 扩展 → Commit Webview 的消息 */
export type CommitToWebview =
  | {
      type: 'state';
      repos: Array<{ root: string; name: string }>;
      repo: CommitRepoSummary | null;
      changes: WorkingFileChange[];
      lastCommit: LastCommitInfo | null;
      persisted: CommitViewPersistedState;
      /** 当前仓库中存在按代码块 / 按行部分勾选的文件摘要 */
      partial: Record<string, CommitSelectionSummary>;
    }
  | { type: 'history'; items: CommitHistoryItem[] }
  | { type: 'busy'; busy: boolean; label?: string }
  | { type: 'commitResult'; ok: boolean; hash?: string; pushed?: boolean; message: string; clearMessage?: boolean }
  | { type: 'selectFile'; file: string }
  | { type: 'fileSelection'; file: string; state: CommitCheckState; summary?: CommitSelectionSummary }
  | { type: 'notice'; kind: 'info' | 'warning' | 'error'; text: string };

/** Commit Webview → 扩展的消息 */
export type CommitFromWebview =
  | { type: 'ready' }
  | { type: 'refresh' }
  | { type: 'selectRepo'; root: string }
  | { type: 'syncState'; state: CommitViewPersistedState }
  | { type: 'setFileSelection'; paths: string[]; included: boolean }
  | { type: 'openDiff'; file: string; oldPath?: string; status: WorkingChangeStatus; unversioned: boolean }
  | { type: 'openSource'; file: string }
  | { type: 'commit'; paths: string[]; message: string; options: CommitOptions }
  | { type: 'rollback'; paths: string[] }
  | { type: 'deleteUnversioned'; paths: string[] }
  | { type: 'stash'; paths: string[] }
  | { type: 'addToGitignore'; paths: string[] }
  | { type: 'requestHistory' };
