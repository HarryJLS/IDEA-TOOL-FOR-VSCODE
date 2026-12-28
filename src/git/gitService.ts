import { spawn } from 'child_process';

/**
 * git 读取能力的抽象。
 *
 * 当前由 spawn git CLI 实现。之所以抽象成接口，是因为将来若遇到超大仓库
 * （百万级 commit 且无 commit-graph），可以把这一层换成 Rust + libgit2 的
 * 原生实现，而面板生命周期、graph 布局、Webview 渲染完全不需要改动。
 */
/** git.run 的流式安全选项，用于在大文件或二进制预览时提前终止子进程，避免 OOM */
export interface GitRunOptions {
  /** 允许的最大 stdout 字节数，超出后立即终止进程并抛出 GitOutputLimitError */
  maxBytes?: number;
  /** 为 true 时在 stdout 中检测到 NUL 字节即判定为二进制，立即终止进程并抛出 GitBinaryError */
  rejectBinary?: boolean;
  /** 取消信号：触发后立即终止子进程并抛出 GitCancelledError，用于让被新请求取代的检索不再占用队列 */
  signal?: AbortSignal;
  /** 执行通道：默认通道串行执行；检索走独立通道，避免整条历史扫描期间阻塞面板的其它只读调用 */
  lane?: 'search';
  /** 追加到进程环境变量（如临时 GIT_INDEX_FILE），会覆盖同名继承变量 */
  env?: Record<string, string>;
}

export interface IGitService {
  /** 仓库工作区根目录 */
  readonly root: string;
  /** 执行 git 命令，返回 stdout 文本；失败抛 GitError */
  run(args: string[], input?: string, options?: GitRunOptions): Promise<string>;
}

/** git 命令执行失败，携带 stderr 便于上层提示用户 */
export class GitError extends Error {
  constructor(message: string, readonly code: number) {
    super(message);
    this.name = 'GitError';
  }
}

/** 流式读取中检测到二进制内容（含 NUL 字节）并已提前中止 */
export class GitBinaryError extends GitError {
  constructor() {
    super('检测到二进制内容', -2);
    this.name = 'GitBinaryError';
  }
}

/** 流式读取超过 maxBytes 限制并已提前中止 */
export class GitOutputLimitError extends GitError {
  constructor(readonly bytesRead: number, readonly limit: number) {
    super(`输出超过上限 (${limit} bytes)`, -3);
    this.name = 'GitOutputLimitError';
  }
}

/** 调用方通过取消信号主动终止了命令（结果已无人需要） */
export class GitCancelledError extends GitError {
  constructor() {
    super('已取消', -4);
    this.name = 'GitCancelledError';
  }
}

/**
 * 判断读取 `ref:file` 失败是否只是因为「该版本里没有这个路径」。
 *
 * `git show <ref>:<path>` 在路径不存在与 ref 失效时都会报
 * "fatal: path '...' exists on disk, but not in '<ref>'"，仅凭报错文案无法区分，
 * 因此用 cat-file 复核两次：路径确实不存在、且 ref 本身仍是有效提交时返回 true，
 * 调用方据此把该侧当作空内容（新增文件的旧侧、删除文件的新侧）。
 */
export async function isPathMissingInRevision(
  git: IGitService,
  ref: string,
  file: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    // 复核路径在目标版本里是否存在；存在说明读取失败另有原因，不能当成空内容
    await git.run(['cat-file', '-e', `${ref}:${file}`], undefined, { signal });
    return false;
  } catch (pathError) {
    if (signal?.aborted) throw pathError;
    try {
      // 再确认 ref 本身是有效提交；ref 失效时保留原始错误，避免把整侧内容误判为空
      await git.run(['cat-file', '-e', `${ref}^{commit}`], undefined, { signal });
      return true;
    } catch (refError) {
      if (signal?.aborted) throw refError;
      return false;
    }
  }
}

/**
 * 基于 git CLI 的实现。
 *
 * 低资源占用的关键点：
 * 1. 同一通道内的命令串行执行，避免并发拉起大量 git 进程拉高 CPU 与内存峰值；
 *    检索走独立通道（lane: 'search'），不阻塞面板的其它只读调用，同一实例最多同时两个 git 进程；
 * 2. GIT_OPTIONAL_LOCKS=0，只读操作不去抢仓库锁，不影响用户正常写操作；
 * 3. 调用方通过 --max-count 分页，单次只产出固定条数，内存可控；
 * 4. 大文件/二进制预览通过 maxBytes / rejectBinary 流式早停，绝不把大文件读爆堆内存；
 * 5. 被新请求取代的检索通过 signal 终止子进程，过期扫描不必跑完。
 */
export class GitCliService implements IGitService {
  /** 串行队列：上一个命令结束后才启动下一个 */
  private chain: Promise<unknown> = Promise.resolve();
  /** 检索通道的串行队列：与默认队列互不等待 */
  private searchChain: Promise<unknown> = Promise.resolve();

  constructor(readonly root: string) {}

  run(args: string[], input?: string, options?: GitRunOptions): Promise<string> {
    // 检索走独立队列；其余调用仍走默认队列，两条队列各自串行
    const isSearch = options?.lane === 'search';
    const next = (isSearch ? this.searchChain : this.chain).then(() => this.exec(args, input, options));
    // 吞掉错误，保证单个命令失败不会让后续队列永久卡死
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    if (isSearch) this.searchChain = settled;
    else this.chain = settled;
    return next;
  }

  private exec(args: string[], input?: string, options?: GitRunOptions): Promise<string> {
    return new Promise((resolve, reject) => {
      const signal = options?.signal;
      // 排队期间已被取消的请求不必再拉起子进程
      if (signal?.aborted) {
        reject(new GitCancelledError());
        return;
      }

      const child = spawn(
        'git',
        [
          // 关闭路径转义，否则中文/空格路径会被输出成八进制转义串
          '-c',
          'core.quotepath=false',
          // 明确禁用分页器，避免在特殊环境下挂起等待输入
          '-c',
          'core.pager=cat',
          ...args,
        ],
        {
          cwd: this.root,
          windowsHide: true,
          env: {
            ...process.env,
            // 固定为 C locale，避免本地化文案影响输出解析
            LC_ALL: 'C',
            // 只读操作不写入可选锁文件
            GIT_OPTIONAL_LOCKS: '0',
            // 禁止任何交互式凭据提示，否则可能长时间挂起
            GIT_TERMINAL_PROMPT: '0',
            ...(options?.env ?? {}),
          },
        },
      );

      const out: Buffer[] = [];
      let totalBytes = 0;
      let err = '';
      let aborted: GitError | undefined;
      const maxBytes = options?.maxBytes;
      const rejectBinary = Boolean(options?.rejectBinary);

      // 取消：终止子进程并丢弃已读到的输出；进程关闭后由 close 回调统一以 GitCancelledError 拒绝
      const onAbort = (): void => {
        if (aborted) return;
        aborted = new GitCancelledError();
        out.length = 0;
        child.kill();
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      child.stdout.on('data', (chunk: Buffer) => {
        if (aborted) return;
        if (rejectBinary && chunk.includes(0)) {
          aborted = new GitBinaryError();
          out.length = 0;
          child.kill();
          return;
        }
        totalBytes += chunk.length;
        if (maxBytes !== undefined && totalBytes > maxBytes) {
          aborted = new GitOutputLimitError(totalBytes, maxBytes);
          out.length = 0;
          child.kill();
          return;
        }
        out.push(chunk);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        // 限制错误输出长度，避免异常场景下无限增长
        if (err.length < 8192) err += chunk.toString('utf8');
      });
      child.on('error', (e) => {
        signal?.removeEventListener('abort', onAbort);
        reject(e);
      });
      // blame --contents - 读取编辑器当前内容，包含尚未保存的修改。
      child.stdin.on('error', () => undefined);
      child.stdin.end(input);
      child.on('close', (code) => {
        signal?.removeEventListener('abort', onAbort);
        if (aborted) {
          reject(aborted);
          return;
        }
        if (code === 0) {
          resolve(Buffer.concat(out).toString('utf8'));
        } else {
          reject(new GitError(err.trim() || `git 进程以退出码 ${code} 结束`, code ?? -1));
        }
      });
    });
  }
}
