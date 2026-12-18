import * as vscode from 'vscode';
import {
  GitBinaryError,
  GitOutputLimitError,
  isPathMissingInRevision,
  type IGitService,
} from '../git/gitService';

/** 表示"空树"的哨兵值：新增文件的 diff 左侧用它生成空内容 */
export const EMPTY_TREE_REF = 'EMPTY';

/** 单文件内容上限，超过就不再预览，防止大文件把渲染进程内存打满 */
const MAX_CONTENT_BYTES = 1_500_000;

/** 构造 git-jetlog 快照 URI；逐段编码避免路径里的 # ? 空格被 URI 解析破坏 */
export function buildSnapshotUri(filePath: string, sha: string): vscode.Uri {
  const encoded = filePath.split('/').map(encodeURIComponent).join('/');
  return vscode.Uri.from({
    scheme: GitContentProvider.scheme,
    path: `/${encoded}`,
    query: `sha=${sha}`,
  });
}

/** URI.path 保留构造时逐段编码的内容，只解码一次以保留文件名里的字面 %20。 */
export function decodeSnapshotPath(uri: vscode.Uri): string {
  return uri.path.replace(/^\//, '').split('/').map(segment => {
    try { return decodeURIComponent(segment); } catch { return segment; }
  }).join('/');
}

/**
 * 为原生 diff 编辑器提供某个提交快照下的文件内容。
 *
 * 原生 Diff 与打开历史版本共用此 Provider；大小限制与小型缓存控制内存。
 *
 * URI 形态：git-jetlog:/<path>?sha=<hash|EMPTY>
 */
export class GitContentProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  static readonly scheme = 'git-jetlog';

  /** 有界字节 + 条数双重 LRU 缓存：键包含仓库根路径，多仓库切换或重复 bind 时无需清空缓存 */
  private readonly cache = new Map<string, { content: string; bytes: number }>();
  private readonly inflight = new Map<string, Promise<string>>();
  private cacheBytes = 0;
  private static readonly CACHE_LIMIT = 64;
  private static readonly MAX_CACHE_BYTES = 24 * 1024 * 1024;
  /** 当前绑定的仓库；多根工作区切换仓库时由外部重绑，避免注册多个同名 scheme */
  private git: IGitService | undefined;

  /** 绑定（或切换）数据源；缓存键已隔离仓库根路径，避免重复 bind 使 LRU 失效 */
  bind(git: IGitService): void {
    this.git = git;
  }

  private putCache(key: string, content: string): void {
    const bytes = Buffer.byteLength(content, 'utf8');
    const existing = this.cache.get(key);
    if (existing) {
      this.cacheBytes -= existing.bytes;
      this.cache.delete(key);
    }
    this.cache.set(key, { content, bytes });
    this.cacheBytes += bytes;
    while (
      this.cache.size > GitContentProvider.CACHE_LIMIT ||
      (this.cacheBytes > GitContentProvider.MAX_CACHE_BYTES && this.cache.size > 1)
    ) {
      const oldest = this.cache.entries().next().value;
      if (!oldest) break;
      this.cache.delete(oldest[0]);
      this.cacheBytes -= oldest[1].bytes;
    }
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const sha = new URLSearchParams(uri.query).get('sha') ?? '';
    const filePath = decodeSnapshotPath(uri);

    if (!sha || sha === EMPTY_TREE_REF) return '';

    // 取局部引用，避免 await 期间 this.git 被切换导致的一致性问题
    const git = this.git;
    if (!git) return '// 尚未绑定仓库';

    const immutableSha = /^[\da-f]{40,64}$/i.test(sha);
    const key = `${git.root}\0${sha}:${filePath}`;
    if (immutableSha) {
      const cached = this.cache.get(key);
      if (cached !== undefined) {
        // 命中后挪到队尾，维持 LRU 顺序
        this.cache.delete(key);
        this.cache.set(key, cached);
        return cached.content;
      }
      const pending = this.inflight.get(key);
      if (pending) return pending;
    }

    const load = (async (): Promise<string> => {
      let content: string;
      try {
        content = await git.run(['show', `${sha}:${filePath}`], undefined, {
          maxBytes: MAX_CONTENT_BYTES,
          rejectBinary: true,
        });
      } catch (e) {
        const errName =
          typeof e === 'object' && e !== null && 'name' in e
            ? String((e as { name: unknown }).name)
            : '';
        if (e instanceof GitBinaryError || errName === 'GitBinaryError') {
          return '// 二进制文件，无法以文本形式预览';
        }
        if (e instanceof GitOutputLimitError || errName === 'GitOutputLimitError') {
          return `// 文件超过 ${Math.round(MAX_CONTENT_BYTES / 1024)} KB 预览上限，已跳过以节省内存`;
        }
        // 该版本里没有这个路径（新增文件的旧侧、删除文件的新侧）：按空内容处理，
        // 否则原生对比会把一侧显示成一段 git 报错注释
        if (await isPathMissingInRevision(git, sha, filePath)) return '';
        const reason = e instanceof Error ? e.message : String(e);
        return `// 无法读取该文件在 ${sha.slice(0, 7)} 中的内容\n// ${reason}`;
      }

      // 二进制内容含 NUL 字符，转文本没有意义，也不该进缓存（兼容非流式 mock 实现）
      if (content.includes('\u0000')) {
        return '// 二进制文件，无法以文本形式预览';
      }
      if (Buffer.byteLength(content) > MAX_CONTENT_BYTES) {
        return `// 文件约 ${Math.round(Buffer.byteLength(content) / 1024)} KB，超过预览上限，已跳过以节省内存`;
      }

      if (immutableSha) {
        this.putCache(key, content);
      }
      return content;
    })();

    if (!immutableSha) return load;
    this.inflight.set(key, load);
    try {
      return await load;
    } finally {
      this.inflight.delete(key);
    }
  }

  dispose(): void {
    this.cache.clear();
    this.inflight.clear();
    this.cacheBytes = 0;
  }
}
