import type { BranchRef } from '../types';
import type { IGitService } from './gitService';

const FIELD = '\x1f';
const RECORD = '\x1e';
const RE_AHEAD = /ahead (\d+)/;
const RE_BEHIND = /behind (\d+)/;
const COLLATOR = new Intl.Collator();

/**
 * 一次性读取所有本地与远程分支。
 *
 * 性能要点：用 for-each-ref 单次调用拿全量信息（含 upstream:track 的 ahead/behind），
 * 避免为每个分支单独跑 rev-list 造成进程风暴——这是很多 Git 插件卡顿的主因。
 */
export async function listBranches(git: IGitService): Promise<BranchRef[]> {
  const format =
    ['%(refname)', '%(objectname:short)', '%(upstream:short)', '%(upstream:track)', '%(HEAD)'].join(FIELD) +
    RECORD;

  const out = await git.run(['for-each-ref', `--format=${format}`, 'refs/heads', 'refs/remotes']);
  const branches: BranchRef[] = [];

  for (const raw of out.split(RECORD)) {
    const text = raw.trim();
    if (!text) continue;

    const [fullName, hash, upstream, track, headMark] = text.split(FIELD);
    if (!fullName) continue;

    const isRemote = fullName.startsWith('refs/remotes/');
    const name = isRemote ? fullName.slice('refs/remotes/'.length) : fullName.slice('refs/heads/'.length);

    // origin/HEAD 这类指向性符号引用没有展示价值，跳过
    if (isRemote && name.endsWith('/HEAD')) continue;

    branches.push({
      name,
      fullName,
      hash,
      isRemote,
      isCurrent: headMark === '*',
      upstream: upstream || '',
      ahead: parseTrack(track, 'ahead'),
      behind: parseTrack(track, 'behind'),
    });
  }

  // 本地分支在前，当前分支置顶，其余按名称排序，与 JetBrains 的排列习惯一致
  branches.sort((a, b) => {
    if (a.isRemote !== b.isRemote) return a.isRemote ? 1 : -1;
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    return COLLATOR.compare(a.name, b.name);
  });

  return branches;
}

/** 从 "[ahead 3, behind 1]" 这类串里取出指定方向的计数 */
function parseTrack(track: string, key: 'ahead' | 'behind'): number {
  if (!track) return 0;
  const m = (key === 'ahead' ? RE_AHEAD : RE_BEHIND).exec(track);
  return m ? Number(m[1]) : 0;
}
