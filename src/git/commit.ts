import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type {
  CommitHistoryItem,
  CommitOptions,
  CommitRepoSummary,
  LastCommitInfo,
  WorkingChangeStatus,
  WorkingFileChange,
} from '../types';
import type { IGitService } from './gitService';

const UNMERGED_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
const RE_AHEAD = /\bahead (\d+)/;
const RE_BEHIND = /\bbehind (\d+)/;

export interface CommitResult {
  hash: string;
  shortHash: string;
  pushed: boolean;
  pushError?: string;
}

export interface RollbackOptions {
  deleteUnversioned: boolean;
}

export interface CommitSnapshot {
  summary: CommitRepoSummary;
  changes: WorkingFileChange[];
  lastCommit: LastCommitInfo | null;
}

interface ParsedBranchHeader {
  branch: string;
  upstream: string;
  ahead: number;
  behind: number;
  hasHead: boolean;
  detached: boolean;
}

/**
 * 解析 `git status --porcelain=v1 -b -z` 的首条分支头记录（不含前导 `## `）。
 * 依赖 GitCliService 固定的 LC_ALL=C 环境。
 */
export function parseBranchHeader(rawHeader: string): ParsedBranchHeader {
  const text = rawHeader.startsWith('## ') ? rawHeader.slice(3).trim() : rawHeader.trim();

  if (text.startsWith('No commits yet on ')) {
    return {
      branch: text.slice('No commits yet on '.length),
      upstream: '',
      ahead: 0,
      behind: 0,
      hasHead: false,
      detached: false,
    };
  }
  if (text.startsWith('Initial commit on ')) {
    return {
      branch: text.slice('Initial commit on '.length),
      upstream: '',
      ahead: 0,
      behind: 0,
      hasHead: false,
      detached: false,
    };
  }
  if (text === 'HEAD (no branch)' || text.startsWith('HEAD (')) {
    return {
      branch: 'HEAD',
      upstream: '',
      ahead: 0,
      behind: 0,
      hasHead: true,
      detached: true,
    };
  }

  let refPart = text;
  let track = '';
  const trackMatch = /\s+\[([^\]]+)\]$/.exec(text);
  if (trackMatch) {
    refPart = text.slice(0, trackMatch.index);
    track = trackMatch[1];
  }

  const dotsIdx = refPart.indexOf('...');
  const branch = dotsIdx >= 0 ? refPart.slice(0, dotsIdx) : refPart;
  const upstream = dotsIdx >= 0 ? refPart.slice(dotsIdx + 3) : '';
  const aheadMatch = track ? RE_AHEAD.exec(track) : null;
  const behindMatch = track ? RE_BEHIND.exec(track) : null;

  return {
    branch: branch || 'HEAD',
    upstream,
    ahead: aheadMatch ? Number(aheadMatch[1]) : 0,
    behind: behindMatch ? Number(behindMatch[1]) : 0,
    hasHead: true,
    detached: false,
  };
}

/**
 * 解析 `git status --porcelain=v1 -z -uall` 输出。
 *
 * 注意 porcelain v1 `-z` 下重命名/复制记录的顺序是：
 *   `XY newPath\0oldPath\0`
 * 与 diff-tree 的 `oldPath\0newPath\0` 相反，这里必须严格区分。
 */
export function parsePorcelainStatus(out: string): WorkingFileChange[] {
  const tokens = out.split('\0');
  const items: WorkingFileChange[] = [];
  let i = 0;

  while (i < tokens.length) {
    const entry = tokens[i++];
    if (!entry || entry.length < 3) continue;

    const xy = entry.slice(0, 2);
    // 跳过 `git status -b` 输出的分支头记录
    if (xy === '##') continue;
    const filePath = entry.slice(3);
    if (!filePath || xy === '!!') continue;

    const x = xy[0];
    const y = xy[1];

    let oldPath: string | undefined;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      oldPath = tokens[i++] || undefined;
    }

    if (xy === '??') {
      items.push({
        path: filePath,
        status: '?',
        unversioned: true,
        xy,
        staged: false,
        unstaged: true,
      });
      continue;
    }

    items.push({
      path: filePath,
      oldPath,
      status: resolveStatus(xy),
      unversioned: false,
      xy,
      staged: x !== ' ' && x !== '?',
      unstaged: y !== ' ' && y !== '?',
    });
  }

  return items.sort(compareChangePath);
}

const COLLATOR = new Intl.Collator();

function compareChangePath(a: WorkingFileChange, b: WorkingFileChange): number {
  return COLLATOR.compare(a.path, b.path);
}

function resolveStatus(xy: string): WorkingChangeStatus {
  if (UNMERGED_CODES.has(xy)) return 'U';
  const x = xy[0];
  const y = xy[1];
  if (x === 'R' || y === 'R') return 'R';
  if (x === 'C' || y === 'C') return 'C';
  if (x === 'A') return y === 'D' ? 'D' : 'A';
  if (x === 'D' || y === 'D') return 'D';
  if (x === 'T' || y === 'T') return 'T';
  return 'M';
}

/** 读取当前仓库工作区变更列表（含全部未跟踪文件） */
export async function getWorkingStatus(git: IGitService): Promise<WorkingFileChange[]> {
  const out = await git.run(['status', '--porcelain=v1', '-z', '-uall']);
  return parsePorcelainStatus(out);
}

/** 获取实际 .git 目录绝对路径（同时兼容 worktree 与 submodule） */
export async function resolveGitDir(git: IGitService): Promise<string | undefined> {
  try {
    const out = await git.run(['rev-parse', '--absolute-git-dir']);
    return out.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function isMergingRepo(git: IGitService, gitDir?: string): Promise<boolean> {
  if (gitDir) {
    try {
      await fs.access(path.join(gitDir, 'MERGE_HEAD'));
      return true;
    } catch {
      return false;
    }
  }
  return refExists(git, 'MERGE_HEAD');
}

/**
 * 单次刷新所需的全量快照：用 1 次 `status --porcelain=v1 -b -z -uall` 同时拿到
 * 分支/上游/领先落后与全部工作区变更，避免每次保存触发 6~8 个串行 git 进程。
 */
export async function getCommitSnapshot(
  git: IGitService,
  gitDir?: string,
): Promise<CommitSnapshot> {
  const [statusOut, isMerging] = await Promise.all([
    git.run(['status', '--porcelain=v1', '-b', '-z', '-uall']),
    isMergingRepo(git, gitDir),
  ]);

  const firstNul = statusOut.indexOf('\0');
  const headerRaw = firstNul >= 0 ? statusOut.slice(0, firstNul) : statusOut;
  const parsed = parseBranchHeader(headerRaw);
  const changes = parsePorcelainStatus(firstNul >= 0 ? statusOut.slice(firstNul + 1) : '');

  const lastCommit = parsed.hasHead ? await getLastCommit(git) : null;
  const branch = parsed.detached ? (lastCommit?.shortHash || 'HEAD') : parsed.branch;

  return {
    summary: {
      root: git.root,
      name: path.basename(git.root),
      branch,
      upstream: parsed.upstream,
      ahead: parsed.ahead,
      behind: parsed.behind,
      hasHead: parsed.hasHead,
      isMerging,
    },
    changes,
    lastCommit,
  };
}

/** 读取当前仓库的分支、上游领先/落后计数、HEAD 与合并状态 */
export async function getRepoSummary(git: IGitService, gitDir?: string): Promise<CommitRepoSummary> {
  const [statusOut, isMerging] = await Promise.all([
    git.run(['status', '--porcelain=v1', '-b', '-z', '--untracked-files=no']),
    isMergingRepo(git, gitDir),
  ]);

  const firstNul = statusOut.indexOf('\0');
  const headerRaw = firstNul >= 0 ? statusOut.slice(0, firstNul) : statusOut;
  const parsed = parseBranchHeader(headerRaw);

  let branch = parsed.branch;
  if (parsed.detached && parsed.hasHead) {
    try {
      branch = (await git.run(['rev-parse', '--short', 'HEAD'])).trim() || 'HEAD';
    } catch {
      branch = 'HEAD';
    }
  }

  return {
    root: git.root,
    name: path.basename(git.root),
    branch,
    upstream: parsed.upstream,
    ahead: parsed.ahead,
    behind: parsed.behind,
    hasHead: parsed.hasHead,
    isMerging,
  };
}

/** 获取最近一次提交信息（用于 Amend 自动填充与 Diff 基线 SHA） */
export async function getLastCommit(git: IGitService): Promise<LastCommitInfo | null> {
  try {
    const out = await git.run(['log', '-1', '--format=%H%x1f%h%x1f%s%x1f%B']);
    if (!out.trim()) return null;
    const [hash = '', shortHash = '', subject = '', ...rest] = out.split('\x1f');
    if (!hash) return null;
    return {
      hash: hash.trim(),
      shortHash: shortHash.trim(),
      subject: subject.trim(),
      message: rest.join('\x1f').trimEnd(),
    };
  } catch {
    return null;
  }
}

/** 读取最近的提交消息历史，供提交消息历史下拉框选择 */
export async function getCommitMessageHistory(
  git: IGitService,
  limit = 20,
): Promise<CommitHistoryItem[]> {
  try {
    const out = await git.run([
      'log',
      '-n',
      String(limit),
      '--format=%H%x1f%h%x1f%s%x1f%aI%x1f%B%x1e',
    ]);
    if (!out) return [];
    const items: CommitHistoryItem[] = [];
    for (const raw of out.split('\x1e')) {
      const record = raw.replace(/^\r?\n/, '');
      if (!record) continue;
      const [hash = '', shortHash = '', subject = '', date = '', ...rest] = record.split('\x1f');
      if (!hash) continue;
      items.push({
        hash: hash.trim(),
        shortHash: shortHash.trim(),
        subject: subject.trim(),
        date: date.trim(),
        message: rest.join('\x1f').trimEnd(),
      });
    }
    return items;
  } catch {
    return [];
  }
}

/**
 * 复刻 IntelliJ IDEA 的「勾选即提交」逻辑：
 * - 只提交选中的路径（包含已勾选的未跟踪文件），不影响未勾选文件（即使它们已在暂存区）；
 * - Amend 允许 0 文件（仅修改最近一次提交说明）；
 * - 若提交失败（例如 pre-commit hook 拦截），自动清理本次为未跟踪文件临时加上的 intent-to-add，
 *   不污染用户的暂存区状态；
 * - 若勾选了 Commit and Push，提交成功后自动推送当前分支，推送失败单独返回，不掩盖已成功的提交。
 */
export async function commitChanges(
  git: IGitService,
  selectedPaths: string[],
  message: string,
  options: CommitOptions,
): Promise<CommitResult> {
  const trimmed = message.trim();
  if (!trimmed) {
    throw new Error('请填写提交信息');
  }
  const uniquePaths = Array.from(new Set(selectedPaths));
  if (!options.amend && uniquePaths.length === 0) {
    throw new Error('请至少选择一个要提交的文件');
  }

  const [statusList, hasHead, isMerging] = await Promise.all([
    getWorkingStatus(git),
    refExists(git, 'HEAD'),
    refExists(git, 'MERGE_HEAD'),
  ]);

  if (options.amend && !hasHead) {
    throw new Error('当前仓库还没有任何提交，无法 Amend');
  }

  const byPath = new Map(statusList.map((item) => [item.path, item]));
  const commitFlags: string[] = [];
  if (options.amend) commitFlags.push('--amend');
  if (options.signoff) commitFlags.push('--signoff');
  if (options.noVerify) commitFlags.push('--no-verify');
  if (options.author.trim()) commitFlags.push(`--author=${options.author.trim()}`);

  if (options.amend && uniquePaths.length === 0) {
    // 仅修改提交说明（及可选 author / signoff），不带入暂存区里未勾选的变更
    await git.run(['commit', '--only', ...commitFlags, '-F', '-'], trimmed);
  } else if (!hasHead) {
    // 空仓库首次提交不支持 --only：若暂存区存在未勾选文件，先临时移出，提交后再恢复
    const selectedSet = new Set(uniquePaths);
    const unrelatedStaged = statusList
      .filter((s) => s.staged && !selectedSet.has(s.path))
      .map((s) => s.path);

    if (unrelatedStaged.length > 0) {
      await git.run(['rm', '--cached', '-q', '--', ...unrelatedStaged]);
    }
    try {
      await git.run(['add', '-A', '--', ...uniquePaths]);
      await git.run(['commit', ...commitFlags, '-F', '-'], trimmed);
    } finally {
      if (unrelatedStaged.length > 0) {
        await git.run(['add', '--', ...unrelatedStaged]).catch(() => undefined);
      }
    }
  } else if (isMerging) {
    // 合并状态下 git 禁止 partial commit (--only)，将已选路径加入暂存区后完成合并提交
    const pathspecs = expandRenamePaths(uniquePaths, byPath);
    if (pathspecs.length > 0) {
      await git.run(['add', '-A', '--', ...pathspecs]);
    }
    await git.run(['commit', ...commitFlags, '-F', '-'], trimmed);
  } else {
    // 标准路径：对已勾选的未跟踪文件先 `git add -N`（intent-to-add），
    // 再用 `git commit --only` 原子提交勾选文件，完全保留暂存区里未勾选文件的原状。
    const unversionedPaths = uniquePaths.filter((p) => byPath.get(p)?.unversioned);
    const pathspecs = expandRenamePaths(uniquePaths, byPath);

    if (unversionedPaths.length > 0) {
      await git.run(['add', '-N', '--', ...unversionedPaths]);
    }
    try {
      await git.run(['commit', '--only', ...commitFlags, '-F', '-', '--', ...pathspecs], trimmed);
    } catch (err) {
      if (unversionedPaths.length > 0) {
        await git.run(['reset', '-q', '--', ...unversionedPaths]).catch(() => undefined);
      }
      throw err;
    }
  }

  const hash = (await git.run(['rev-parse', 'HEAD'])).trim();
  const shortHash = hash.slice(0, 7);

  if (!options.push) {
    return { hash, shortHash, pushed: false };
  }

  try {
    await pushCurrentBranch(git);
    return { hash, shortHash, pushed: true };
  } catch (err) {
    return {
      hash,
      shortHash,
      pushed: false,
      pushError: err instanceof Error ? err.message : String(err),
    };
  }
}

/** 一次提交流程中的单个文件：`partialText` 存在时只提交该文件的这部分内容。 */
export interface CommitFileSelection {
  path: string;
  /** 按代码块 / 行选择后的完整文件文本；未提供表示提交文件的全部变更 */
  partialText?: string;
}

/**
 * 提交选中的文件，支持同一次提交里混用「整文件提交」与「按代码块 / 行部分提交」。
 *
 * - 没有部分提交时直接沿用 `commitChanges` 的 `git commit --only` 流程；
 * - 存在部分提交时，在临时 index 上从 HEAD 树出发：整文件路径用 `git add -A` 写入工作区当前内容，
 *   部分提交路径用 `hash-object` + `update-index` 写入所选文本，再一次性 `git commit`；
 * - 不修改用户真实暂存区里未勾选的内容，提交成功后只把本次提交路径同步到新 HEAD；
 * - Amend / signoff / author / no-verify / 提交后推送语义与整文件提交保持一致。
 */
export async function commitSelectedFiles(
  git: IGitService,
  selections: readonly CommitFileSelection[],
  message: string,
  options: CommitOptions,
): Promise<CommitResult> {
  const bySelectedPath = new Map<string, string | undefined>();
  for (const selection of selections) {
    if (!selection || typeof selection.path !== 'string') continue;
    const path = selection.path;
    if (typeof selection.partialText === 'string') {
      bySelectedPath.set(path, selection.partialText);
    } else if (!bySelectedPath.has(path)) {
      bySelectedPath.set(path, undefined);
    }
  }
  const selectedPaths = Array.from(bySelectedPath.keys());
  const partialEntries = selectedPaths
    .map((path) => [path, bySelectedPath.get(path)] as const)
    .filter((entry): entry is readonly [string, string] => entry[1] !== undefined);
  if (partialEntries.length === 0) {
    return commitChanges(git, selectedPaths, message, options);
  }

  const trimmed = message.trim();
  if (!trimmed) {
    throw new Error('请填写提交信息');
  }
  if (!options.amend && selectedPaths.length === 0) {
    throw new Error('请至少选择一个要提交的文件');
  }

  const [statusList, hasHead, isMerging] = await Promise.all([
    getWorkingStatus(git),
    refExists(git, 'HEAD'),
    refExists(git, 'MERGE_HEAD'),
  ]);

  if (options.amend && !hasHead) {
    throw new Error('当前仓库还没有任何提交，无法 Amend');
  }
  if (isMerging) {
    throw new Error('合并状态下暂不支持按代码块 / 行提交，请先完成合并或整文件提交');
  }

  const byPath = new Map(statusList.map((item) => [item.path, item]));
  for (const [filePath] of partialEntries) {
    if (!filePath) throw new Error('缺少要提交的文件路径');
    const item = byPath.get(filePath);
    if (!item) {
      throw new Error('该文件已没有未提交的更改');
    }
    if (item.status === 'D' || item.status === 'R' || item.status === 'C' || UNMERGED_CODES.has(item.xy)) {
      throw new Error('仅支持对修改或新增的文件按代码块 / 行提交');
    }
  }

  const commitFlags: string[] = [];
  if (options.amend) commitFlags.push('--amend');
  if (options.signoff) commitFlags.push('--signoff');
  if (options.noVerify) commitFlags.push('--no-verify');
  if (options.author.trim()) commitFlags.push(`--author=${options.author.trim()}`);

  const partialSet = new Set(partialEntries.map(([filePath]) => filePath));
  const wholePaths = selectedPaths.filter((filePath) => !partialSet.has(filePath));

  const tempIndex = path.join(
    os.tmpdir(),
    `idea-git-partial-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  const env = { GIT_INDEX_FILE: tempIndex };
  try {
    await git.run(hasHead ? ['read-tree', 'HEAD'] : ['read-tree', '--empty'], undefined, { env });

    // 整文件提交：把所选路径在工作区里的当前状态写入临时 index（含重命名的旧路径、删除与未跟踪文件）
    if (wholePaths.length > 0) {
      const pathspecs = expandRenamePaths(wholePaths, byPath);
      await git.run(['add', '-A', '--', ...pathspecs], undefined, { env });
    }

    for (const [filePath, partialText] of partialEntries) {
      // 保留原有可执行位，新文件默认 100644
      let mode = '100644';
      try {
        const ls = await git.run(['ls-files', '-s', '--', filePath]);
        const match = /^(\d{6})\s/.exec(ls.trim());
        if (match) mode = match[1];
      } catch {
        /* fall back to regular file mode */
      }
      const blob = (await git.run(['hash-object', '-w', '--stdin'], partialText)).trim();
      if (!/^[\da-f]{40,64}$/i.test(blob)) {
        throw new Error('写入 Git 对象失败，无法提交所选内容');
      }
      await git.run(
        ['update-index', '--add', '--cacheinfo', `${mode},${blob},${filePath}`],
        undefined,
        { env },
      );
    }

    await git.run(['commit', ...commitFlags, '-F', '-'], trimmed, { env });
  } finally {
    await fs.rm(tempIndex, { force: true }).catch(() => undefined);
    await fs.rm(`${tempIndex}.lock`, { force: true }).catch(() => undefined);
  }

  const hash = (await git.run(['rev-parse', 'HEAD'])).trim();
  const shortHash = hash.slice(0, 7);

  // 真实暂存区同步为新 HEAD 的已提交路径；未选中的文件（包括暂存区里的其他更改）保持原样
  const committedPathspecs = expandRenamePaths(selectedPaths, byPath);
  if (committedPathspecs.length > 0) {
    await git.run(['reset', '-q', 'HEAD', '--', ...committedPathspecs]).catch(() => undefined);
  }

  if (!options.push) {
    return { hash, shortHash, pushed: false };
  }

  try {
    await pushCurrentBranch(git);
    return { hash, shortHash, pushed: true };
  } catch (err) {
    return {
      hash,
      shortHash,
      pushed: false,
      pushError: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * 仅提交单个文件中的一部分内容（选中的代码块或代码行）。
 * 保留旧入口，语义等价于只包含一个部分文件的 `commitSelectedFiles`。
 */
export async function commitPartialChange(
  git: IGitService,
  filePath: string,
  partialText: string,
  message: string,
  options: CommitOptions,
): Promise<CommitResult> {
  if (!filePath) throw new Error('缺少要提交的文件路径');
  return commitSelectedFiles(git, [{ path: filePath, partialText }], message, options);
}

/** 推送当前分支；无上游分支时自动选择 origin 或首个 remote 建立跟踪 */
async function pushCurrentBranch(git: IGitService): Promise<void> {
  const summary = await getRepoSummary(git);
  if (summary.upstream) {
    await git.run(['push']);
    return;
  }

  // detached HEAD 时没有本地分支名，不能直接用短 hash 推送
  let localBranch = '';
  try {
    localBranch = (await git.run(['symbolic-ref', '--short', 'HEAD'])).trim();
  } catch {
    throw new Error('当前处于 detached HEAD 状态，请先切换到本地分支后再推送');
  }

  const remotes = (await git.run(['remote']))
    .split(/\r?\n/)
    .map((r) => r.trim())
    .filter(Boolean);
  if (remotes.length === 0) {
    throw new Error('当前仓库没有配置远程仓库（remote）');
  }
  const remote = remotes.includes('origin') ? 'origin' : remotes[0];
  await git.run(['push', '-u', remote, localBranch]);
}

/**
 * 回滚选中的本地变更（复刻 IDEA Rollback）。
 *
 * - 已在 HEAD 中的修改/删除/冲突文件：同时撤销暂存区与工作区修改；
 * - 仅在暂存区新增（A）的文件：移出暂存区，若 deleteUnversioned=true 同时删除本地副本；
 * - 重命名文件（R）：恢复旧路径并撤销新路径暂存（若新路径不在 HEAD 则删除新文件）；
 * - 未跟踪文件（??）：仅在 deleteUnversioned=true 时删除。
 */
export async function rollbackFiles(
  git: IGitService,
  selectedPaths: string[],
  options: RollbackOptions,
): Promise<void> {
  const uniquePaths = Array.from(new Set(selectedPaths));
  if (uniquePaths.length === 0) return;

  const [statusList, hasHead] = await Promise.all([
    getWorkingStatus(git),
    refExists(git, 'HEAD'),
  ]);
  const byPath = new Map(statusList.map((item) => [item.path, item]));

  const trackedInHead: string[] = [];
  const stagedAdded: string[] = [];
  const renamed: WorkingFileChange[] = [];
  const unversioned: string[] = [];

  for (const filePath of uniquePaths) {
    const item = byPath.get(filePath);
    if (!item) continue;
    if (item.unversioned) {
      unversioned.push(item.path);
    } else if (item.status === 'R' && item.oldPath) {
      renamed.push(item);
    } else if (item.xy[0] === 'A') {
      stagedAdded.push(item.path);
    } else if (hasHead) {
      trackedInHead.push(item.path);
    } else {
      stagedAdded.push(item.path);
    }
  }

  if (trackedInHead.length > 0) {
    await git.run(['checkout', 'HEAD', '--', ...trackedInHead]);
  }

  for (const item of renamed) {
    const resetPaths = item.oldPath ? [item.path, item.oldPath] : [item.path];
    if (hasHead) {
      await git.run(['reset', '-q', 'HEAD', '--', ...resetPaths]);
      if (item.oldPath) {
        await git.run(['checkout', 'HEAD', '--', item.oldPath]);
      }
      // 仅当新路径本身不存在于 HEAD 时才移除副本，避免误删原本就存在的文件
      const newInHead = await pathExistsInHead(git, item.path);
      if (newInHead) {
        await git.run(['checkout', 'HEAD', '--', item.path]);
      } else {
        await removeRepoFile(git.root, item.path);
      }
    } else {
      await git.run(['rm', '--cached', '-q', '--', ...resetPaths]);
      if (options.deleteUnversioned) {
        await removeRepoFile(git.root, item.path);
      }
    }
  }

  if (stagedAdded.length > 0) {
    if (hasHead) {
      await git.run(['reset', '-q', 'HEAD', '--', ...stagedAdded]);
    } else {
      await git.run(['rm', '--cached', '-q', '--', ...stagedAdded]);
    }
    if (options.deleteUnversioned) {
      await Promise.all(stagedAdded.map((p) => removeRepoFile(git.root, p)));
    }
  }

  if (options.deleteUnversioned && unversioned.length > 0) {
    await Promise.all(unversioned.map((p) => removeRepoFile(git.root, p)));
  }
}

/** 储藏选中的变更文件（IDEA Shelve 在 Git 中的原生等价能力） */
export async function stashFiles(
  git: IGitService,
  selectedPaths: string[],
  message?: string,
): Promise<void> {
  const uniquePaths = Array.from(new Set(selectedPaths));
  const args = ['stash', 'push', '--include-untracked'];
  if (message?.trim()) {
    args.push('-m', message.trim());
  }
  if (uniquePaths.length > 0) {
    const statusList = await getWorkingStatus(git);
    const byPath = new Map(statusList.map((item) => [item.path, item]));
    const pathspecs = expandRenamePaths(uniquePaths, byPath);
    args.push('--', ...pathspecs);
  }
  await git.run(args);
}

/** 将指定相对路径追加到仓库根目录的 .gitignore（自动去重） */
export async function addToGitignore(repoRoot: string, relPaths: string[]): Promise<number> {
  const unique = Array.from(new Set(relPaths.map((p) => p.replace(/\\/g, '/').trim()).filter(Boolean)));
  if (unique.length === 0) return 0;

  const ignoreFile = path.join(repoRoot, '.gitignore');
  let existing = '';
  try {
    existing = await fs.readFile(ignoreFile, 'utf8');
  } catch {
    existing = '';
  }

  const lines = new Set(existing.split(/\r?\n/).map((line) => line.trim()));
  const toAdd = unique.filter((entry) => !lines.has(entry));
  if (toAdd.length === 0) return 0;

  const prefix = existing.length === 0 || existing.endsWith('\n') ? '' : '\n';
  const next = `${existing}${prefix}${toAdd.join('\n')}\n`;
  await fs.writeFile(ignoreFile, next, 'utf8');
  return toAdd.length;
}

/** 把重命名条目的 oldPath 一并展开，保证 git commit --only / stash 能完整处理重命名 */
function expandRenamePaths(
  paths: string[],
  byPath: Map<string, WorkingFileChange>,
): string[] {
  const out = new Set<string>();
  for (const p of paths) {
    out.add(p);
    const item = byPath.get(p);
    if (item?.oldPath) out.add(item.oldPath);
  }
  return Array.from(out);
}

async function refExists(git: IGitService, ref: string): Promise<boolean> {
  try {
    await git.run(['rev-parse', '--verify', '--quiet', ref]);
    return true;
  } catch {
    return false;
  }
}

async function pathExistsInHead(git: IGitService, relPath: string): Promise<boolean> {
  try {
    await git.run(['cat-file', '-e', `HEAD:${relPath}`]);
    return true;
  } catch {
    return false;
  }
}

/** 安全删除仓库内的文件，校验绝对路径绝不越出仓库根目录 */
async function removeRepoFile(repoRoot: string, relPath: string): Promise<void> {
  const resolvedRoot = path.resolve(repoRoot);
  const target = path.resolve(resolvedRoot, relPath);
  const rel = path.relative(resolvedRoot, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`拒绝删除仓库外路径：${relPath}`);
  }
  await fs.rm(target, { force: true, recursive: true });
}
