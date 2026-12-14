import type { IGitService } from './gitService';

export interface BlameLine {
  hash: string;
  /** 当前文档中的行号，从 0 开始。 */
  line: number;
  author: string;
  date: string;
  summary: string;
  /** 该行在归属提交中的路径，可能与重命名后的当前路径不同。 */
  filename: string;
  uncommitted: boolean;
}

const BLAME_HEADER_RE = /^([\da-f]{40,64}) \d+ (\d+)(?: \d+)?$/;
const ALL_ZEROS_RE = /^0+$/;

/** line-porcelain 每行带完整元数据，不依赖作者名、文件名或代码内容的分隔符。 */
export function parseBlame(stdout: string): BlameLine[] {
  const result: BlameLine[] = [];
  let entry: BlameLine | undefined;
  for (const raw of stdout.split('\n')) {
    // 代码行以 \t 开头，直接结束当前条目（不剥离代码本身内容）
    if (entry && raw.startsWith('\t')) {
      result.push(entry);
      entry = undefined;
      continue;
    }
    const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const header = BLAME_HEADER_RE.exec(text);
    if (header) {
      entry = {
        hash: header[1], line: Number(header[2]) - 1,
        author: '', date: '', summary: '', filename: '', uncommitted: ALL_ZEROS_RE.test(header[1]),
      };
    } else if (entry) {
      if (text.startsWith('author ')) entry.author = text.slice(7);
      else if (text.startsWith('author-time ')) {
        const date = new Date(Number(text.slice(12)) * 1000);
        entry.date = Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10);
      } else if (text.startsWith('summary ')) entry.summary = text.slice(8);
      else if (text.startsWith('filename ')) entry.filename = decodeGitPath(text.slice(9));
    }
  }
  return result;
}

/** Git 的带引号路径使用 C 转义，包括 UTF-8 字节的八进制转义。 */
function decodeGitPath(value: string): string {
  if (!value.startsWith('"') || !value.endsWith('"')) return value;
  const parts: Buffer[] = [];
  const escapes: Record<string, string> = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r', '"': '"', '\\': '\\' };
  const inner = value.slice(1, -1);
  const pattern = /\\([0-7]{1,3}|.)/g;
  let offset = 0;
  for (const match of inner.matchAll(pattern)) {
    parts.push(Buffer.from(inner.slice(offset, match.index), 'utf8'));
    parts.push(/^[0-7]+$/.test(match[1])
      ? Buffer.from([parseInt(match[1], 8)])
      : Buffer.from(escapes[match[1]] ?? match[1], 'utf8'));
    offset = match.index! + match[0].length;
  }
  parts.push(Buffer.from(inner.slice(offset), 'utf8'));
  return Buffer.concat(parts).toString('utf8');
}

/** 零分配统计行数，避免对大文件 split('\n') 创建大数组 */
function countLines(text: string): number {
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lines++;
  }
  return lines;
}

export async function blameFile(git: IGitService, file: string, contents: string): Promise<BlameLine[]> {
  if (Buffer.byteLength(contents, 'utf8') > 1_500_000 || countLines(contents) > 20_000) {
    throw new Error('文件超过 1.5 MB 或 20000 行，已跳过 Git Blame 以节省内存。');
  }
  // -- 防止以 - 开头的文件名被当作选项；stdin 避免写临时文件。
  return parseBlame(await git.run(['blame', '--line-porcelain', '--contents', '-', '--', file], contents));
}
