import type { Commit } from '../types';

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
 */
export function buildLogArgs(ref: string, skip: number, max: number): string[] {
  return [
    'log',
    ref,
    `--max-count=${max}`,
    `--skip=${skip}`,
    '--date=iso-strict',
    // date-order 保证父提交一定排在子提交之后，graph 布局算法依赖这个性质
    '--date-order',
    `--format=${FORMAT}`,
  ];
}

/** 解析 git log 输出为提交数组 */
export function parseLog(stdout: string): Commit[] {
  const commits: Commit[] = [];
  for (const raw of stdout.split(RECORD)) {
    const text = raw.trim();
    if (!text) continue;

    const parts = text.split(FIELD);
    // 字段数不足说明是异常行（例如被截断的输出），直接跳过而不是抛错
    if (parts.length < 8) continue;

    commits.push({
      hash: parts[0],
      shortHash: parts[1],
      parents: parts[2] ? parts[2].split(' ').filter(Boolean) : [],
      author: parts[3],
      email: parts[4],
      date: parts[5],
      refs: parseDecorations(parts[6]),
      subject: parts[7] || '(无提交信息)',
    });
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
