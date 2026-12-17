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
const GIT_PATH_ESCAPES: Record<string, string> = {
  a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r', '"': '"', '\\': '\\',
};
const GIT_PATH_ESCAPE_RE = /\\([0-7]{1,3}|.)/g;

interface BlameCommitMeta {
  author: string;
  date: string;
  summary: string;
  filename: string;
  uncommitted: boolean;
}

/**
 * 兼容 --porcelain（同提交只输出一次元数据，体积缩小 10-20 倍）与 --line-porcelain：
 * 按提交哈希缓存元数据，避免对 2 万行文件重复解析日期、路径与正则。
 */
export function parseBlame(stdout: string): BlameLine[] {
  const result: BlameLine[] = [];
  const metaByHash = new Map<string, BlameCommitMeta>();
  let currentHash = '';
  let currentLine = -1;
  let currentMeta: BlameCommitMeta | undefined;
  let entryFilename = '';

  const len = stdout.length;
  let pos = 0;
  while (pos <= len) {
    let nl = stdout.indexOf('\n', pos);
    if (nl === -1) nl = len;
    let end = nl;
    if (end > pos && stdout.charCodeAt(end - 1) === 13) end--;

    // 代码行以 \t 开头，直接结束当前条目（不剥离代码本身内容）
    if (currentMeta && pos < end && stdout.charCodeAt(pos) === 9) {
      result.push({
        hash: currentHash,
        line: currentLine,
        author: currentMeta.author,
        date: currentMeta.date,
        summary: currentMeta.summary,
        filename: entryFilename || currentMeta.filename,
        uncommitted: currentMeta.uncommitted,
      });
      currentMeta = undefined;
      entryFilename = '';
      pos = nl + 1;
      continue;
    }

    if (pos < end) {
      const text = stdout.slice(pos, end);
      if (!currentMeta) {
        const header = BLAME_HEADER_RE.exec(text);
        if (header) {
          currentHash = header[1];
          currentLine = Number(header[2]) - 1;
          currentMeta = metaByHash.get(currentHash);
          if (!currentMeta) {
            currentMeta = {
              author: '',
              date: '',
              summary: '',
              filename: '',
              uncommitted: ALL_ZEROS_RE.test(currentHash),
            };
            metaByHash.set(currentHash, currentMeta);
          }
          entryFilename = '';
        }
      } else if (text.startsWith('author ')) {
        currentMeta.author = text.slice(7);
      } else if (text.startsWith('author-time ')) {
        const date = new Date(Number(text.slice(12)) * 1000);
        currentMeta.date = Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10);
      } else if (text.startsWith('summary ')) {
        currentMeta.summary = text.slice(8);
      } else if (text.startsWith('filename ')) {
        const decoded = decodeGitPath(text.slice(9));
        entryFilename = decoded;
        if (!currentMeta.filename) currentMeta.filename = decoded;
      } else {
        // 兼容异常缺失代码行时的新条目头
        const header = BLAME_HEADER_RE.exec(text);
        if (header) {
          currentHash = header[1];
          currentLine = Number(header[2]) - 1;
          currentMeta = metaByHash.get(currentHash);
          if (!currentMeta) {
            currentMeta = {
              author: '',
              date: '',
              summary: '',
              filename: '',
              uncommitted: ALL_ZEROS_RE.test(currentHash),
            };
            metaByHash.set(currentHash, currentMeta);
          }
          entryFilename = '';
        }
      }
    }

    if (nl === len) break;
    pos = nl + 1;
  }
  return result;
}

/** Git 的带引号路径使用 C 转义，包括 UTF-8 字节的八进制转义。 */
function decodeGitPath(value: string): string {
  if (!value.startsWith('"') || !value.endsWith('"')) return value;
  const parts: Buffer[] = [];
  const inner = value.slice(1, -1);
  GIT_PATH_ESCAPE_RE.lastIndex = 0;
  let offset = 0;
  let match: RegExpExecArray | null;
  while ((match = GIT_PATH_ESCAPE_RE.exec(inner)) !== null) {
    if (match.index > offset) parts.push(Buffer.from(inner.slice(offset, match.index), 'utf8'));
    parts.push(/^[0-7]+$/.test(match[1])
      ? Buffer.from([parseInt(match[1], 8)])
      : Buffer.from(GIT_PATH_ESCAPES[match[1]] ?? match[1], 'utf8'));
    offset = match.index + match[0].length;
  }
  if (offset < inner.length) parts.push(Buffer.from(inner.slice(offset), 'utf8'));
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

export async function blameFile(
  git: IGitService,
  file: string,
  contents: string,
  signal?: AbortSignal,
): Promise<BlameLine[]> {
  if (Buffer.byteLength(contents, 'utf8') > 1_500_000 || countLines(contents) > 20_000) {
    throw new Error('文件超过 1.5 MB 或 20000 行，已跳过 Git Blame 以节省内存。');
  }
  // 使用 --porcelain 代替 --line-porcelain：相同提交的元数据仅输出一次，大幅降低子进程输出与解析开销。
  // -- 防止以 - 开头的文件名被当作选项；stdin 避免写临时文件。
  return parseBlame(await git.run(
    ['blame', '--porcelain', '--contents', '-', '--', file],
    contents,
    { maxBytes: 16 * 1024 * 1024, signal },
  ));
}
