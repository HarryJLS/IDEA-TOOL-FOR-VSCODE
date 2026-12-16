import type { Commit, LogFilter, MatchedIn } from '../types';
import { containsFolded } from './logFilter';

/** 字段分隔符（ASCII Unit Separator），提交信息内容中几乎不可能出现 */
const FIELD = '\x1f';
/** 记录分隔符（ASCII Record Separator） */
const RECORD = '\x1e';

/**
 * git log 的自定义输出格式。
 * 用控制字符做分隔，避免提交信息里的换行、逗号、竖线干扰解析。
 */
const FORMAT = ['%H', '%h', '%P', '%an', '%ae', '%ad', '%D', '%s'].join(FIELD) + RECORD;

/**
 * 构造分页 log 命令。
 * 用 --max-count + --skip 做游标分页，单次输出量恒定，内存不会随仓库规模膨胀。
 *
 * 传入检索条件时由 git 在服务端过滤整条历史，--skip / --max-count 作用在过滤之后的结果上，
 * 因此分页游标对「检索结果」同样成立。
 */
export function buildLogArgs(ref: string, skip: number, max: number, filter?: LogFilter | null): string[] {
  return [
    'log',
    ref,
    `--max-count=${max}`,
    `--skip=${skip}`,
    '--date=iso-strict',
    // date-order 保证父提交一定排在子提交之后，graph 布局算法依赖这个性质
    '--date-order',
    `--format=${FORMAT}`,
    ...buildFilterArgs(filter),
  ];
}

/**
 * 检索条件对应的 git 参数。
 *
 * - --fixed-strings：按字面量匹配，检索词里的 ( [ * 等不会被当成正则，避免用户输入特殊字符时结果出错；
 * - -i：忽略大小写，英文检索词不必区分大小写；
 * - 检索词用 `--opt=value` 形式传入，即使以 - 开头也不会被 git 误解析成选项。
 */
export function buildFilterArgs(filter?: LogFilter | null): string[] {
  if (!filter || !filter.query) return [];
  return [
    '-i',
    '--fixed-strings',
    filter.scope === 'author' ? `--author=${filter.query}` : `--grep=${filter.query}`,
  ];
}

/**
 * 解析 git log 输出为提交数组。
 *
 * 传入检索条件时，会标出「检索词不在列表展示的字段上」的提交：
 * git 的 --grep 匹配整条提交信息（含正文）、--author 匹配姓名与邮箱，而列表只展示标题与姓名，
 * 不标出来用户就看不出这一行为什么被检索出来。
 */
export function parseLog(stdout: string, filter?: LogFilter | null): Array<Commit & { matchedIn?: MatchedIn }> {
  const commits: Array<Commit & { matchedIn?: MatchedIn }> = [];
  for (const raw of stdout.split(RECORD)) {
    const text = raw.trim();
    if (!text) continue;

    const parts = text.split(FIELD);
    // 字段数不足说明是异常行（例如被截断的输出），直接跳过而不是抛错
    if (parts.length < 8) continue;

    const commit: Commit & { matchedIn?: MatchedIn } = {
      hash: parts[0],
      shortHash: parts[1],
      parents: parts[2] ? parts[2].split(' ').filter(Boolean) : [],
      author: parts[3],
      email: parts[4],
      date: parts[5],
      refs: parseDecorations(parts[6]),
      subject: parts[7] || '(无提交信息)',
    };

    // 判断检索词是否落在列表展示的字段上，没有则说明命中在正文或邮箱
    if (filter?.query) {
      const shown = filter.scope === 'author' ? commit.author : commit.subject;
      if (!containsFolded(shown, filter.query)) {
        commit.matchedIn = filter.scope === 'author' ? 'email' : 'body';
      }
    }

    commits.push(commit);
  }
  return commits;
}

/** 把 %D 的装饰串拆成数组，例如 "HEAD -> master, origin/master, tag: v1.0" */
function parseDecorations(raw: string): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}
