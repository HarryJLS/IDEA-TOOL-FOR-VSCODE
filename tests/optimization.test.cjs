const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { loadSource } = require('./helpers.cjs');

test('GitCliService aborts early on binary or oversized output and GitContentProvider preserves LRU cache across bind()', async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'jetlog-opt-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const { GitCliService, GitBinaryError, GitOutputLimitError } = loadSource('src/git/gitService.ts');
  const git = new GitCliService(root);
  await git.run(['init', '-b', 'main']);
  await git.run(['config', 'user.name', 'Test']);
  await git.run(['config', 'user.email', 'test@example.com']);

  await fs.writeFile(path.join(root, 'text.txt'), 'hello world\n');
  await fs.writeFile(path.join(root, 'bin.dat'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
  await fs.writeFile(path.join(root, 'big.txt'), 'x'.repeat(200_000));
  await git.run(['add', '.']);
  await git.run(['commit', '-m', 'init']);
  const sha = (await git.run(['rev-parse', 'HEAD'])).trim();

  await assert.rejects(
    git.run(['show', `${sha}:bin.dat`], undefined, { rejectBinary: true }),
    (err) => err instanceof GitBinaryError,
  );
  await assert.rejects(
    git.run(['show', `${sha}:big.txt`], undefined, { maxBytes: 1024 }),
    (err) => err instanceof GitOutputLimitError,
  );

  // 验证 GitContentProvider 重复 bind(同仓库或切回原仓库) 不会清空 LRU 缓存
  let showCalls = 0;
  const countedGitA = {
    root: '/repo-a',
    async run(args) {
      showCalls++;
      return `A:${args[1]}`;
    },
  };
  const countedGitB = {
    root: '/repo-b',
    async run(args) {
      showCalls++;
      return `B:${args[1]}`;
    },
  };

  const { GitContentProvider } = loadSource('src/provider/gitContentProvider.ts', {});
  const provider = new GitContentProvider();
  const uri = { path: '/file.ts', query: `sha=${sha}` };

  provider.bind(countedGitA);
  assert.equal(await provider.provideTextDocumentContent(uri), `A:${sha}:file.ts`);
  assert.equal(showCalls, 1);

  // 重复 bind 同仓库后仍命中缓存
  provider.bind(countedGitA);
  assert.equal(await provider.provideTextDocumentContent(uri), `A:${sha}:file.ts`);
  assert.equal(showCalls, 1);

  // 切换到 repo-b 不串库，切回 repo-a 缓存依然有效
  provider.bind(countedGitB);
  assert.equal(await provider.provideTextDocumentContent(uri), `B:${sha}:file.ts`);
  assert.equal(showCalls, 2);
  provider.bind(countedGitA);
  assert.equal(await provider.provideTextDocumentContent(uri), `A:${sha}:file.ts`);
  assert.equal(showCalls, 2);

  // 真实 GitCliService 二进制预览返回友好提示而非抛异常
  provider.bind(git);
  const binText = await provider.provideTextDocumentContent({ path: '/bin.dat', query: `sha=${sha}` });
  assert.match(binText, /二进制文件/);
  provider.dispose();
});

test('parseBranchHeader and getCommitSnapshot parse unborn, detached, tracking, and normal branches', async (t) => {
  const { parseBranchHeader, getCommitSnapshot, resolveGitDir } = loadSource('src/git/commit.ts');

  assert.deepEqual(
    { ...parseBranchHeader('## No commits yet on main') },
    { branch: 'main', upstream: '', ahead: 0, behind: 0, hasHead: false, detached: false },
  );
  assert.deepEqual(
    { ...parseBranchHeader('## HEAD (no branch)') },
    { branch: 'HEAD', upstream: '', ahead: 0, behind: 0, hasHead: true, detached: true },
  );
  assert.deepEqual(
    { ...parseBranchHeader('## feat/a...origin/feat/a [ahead 3, behind 2]') },
    { branch: 'feat/a', upstream: 'origin/feat/a', ahead: 3, behind: 2, hasHead: true, detached: false },
  );
  assert.deepEqual(
    { ...parseBranchHeader('## main...origin/main [gone]') },
    { branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0, hasHead: true, detached: false },
  );

  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'jetlog-snap-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { GitCliService } = loadSource('src/git/gitService.ts');
  const git = new GitCliService(root);
  await git.run(['init', '-b', 'main']);
  await git.run(['config', 'user.name', 'Test']);
  await git.run(['config', 'user.email', 'test@example.com']);
  await fs.writeFile(path.join(root, 'a.txt'), 'v1\n');

  const gitDir = await resolveGitDir(git);
  assert.ok(gitDir && gitDir.endsWith('.git'));

  // 空仓库快照：hasHead=false，且能拿到未跟踪文件
  const snap0 = await getCommitSnapshot(git, gitDir);
  assert.equal(snap0.summary.hasHead, false);
  assert.equal(snap0.summary.branch, 'main');
  assert.equal(snap0.lastCommit, null);
  assert.equal(snap0.changes.length, 1);

  await git.run(['add', '.']);
  await git.run(['commit', '-m', 'first']);
  await fs.writeFile(path.join(root, 'a.txt'), 'v2\n');

  const snap1 = await getCommitSnapshot(git, gitDir);
  assert.equal(snap1.summary.hasHead, true);
  assert.equal(snap1.summary.branch, 'main');
  assert.equal(snap1.lastCommit.subject, 'first');
  assert.equal(snap1.changes.length, 1);
  assert.equal(snap1.changes[0].status, 'M');
});

test('computeDiffHunks sliced Myers trace handles multi-hunk edits accurately', () => {
  const { computeDiffHunks } = loadSource('src/git/diffHunks.ts', {});
  const left = Array.from({ length: 200 }, (_, i) => `line-${i}`);
  const right = left.slice();
  // 在多处插入、删除、修改，确保 Myers 回溯覆盖多步 d
  right[5] = 'line-5-mod';
  right.splice(40, 3);
  right.splice(100, 0, 'ins-a', 'ins-b', 'ins-c');
  right[180] = 'line-180-mod';

  const hunks = computeDiffHunks(left.join('\n'), right.join('\n'));
  assert.equal(hunks.length, 4);
  assert.deepEqual({ ...hunks[0] }, { originalStart: 5, originalEnd: 5, modifiedStart: 5, modifiedEnd: 5 });
  assert.equal(hunks[1].originalStart, 40);
  assert.equal(hunks[1].originalEnd, 42);
  assert.equal(hunks[2].modifiedStart, 100);
  assert.equal(hunks[2].modifiedEnd, 102);
  assert.equal(hunks[3].modifiedStart, 180);
});

test('parseBlame handles CRLF and blameColumnWidth handles 20000 lines without stack overflow', () => {
  const { parseBlame } = loadSource('src/git/blame.ts');
  const { blameColumnWidth } = loadSource('src/git/blamePresentation.ts');

  const crlfOut = [
    `${'a'.repeat(40)} 1 1 1`,
    'author 张三',
    'author-time 1748908800',
    'summary feat: crlf',
    'filename foo.ts',
    '\tconst x = 1;',
    '',
  ].join('\r\n');

  const parsed = parseBlame(crlfOut);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].author, '张三');
  assert.equal(parsed[0].filename, 'foo.ts');

  const bigLines = Array.from({ length: 20_000 }, (_, i) => ({
    hash: 'a'.repeat(40),
    line: i,
    author: i === 19_999 ? '超长中文作者姓名测试测试' : 'dev',
    date: '2026-12-07',
    summary: 'msg',
    filename: 'a.ts',
    uncommitted: false,
  }));
  const width = blameColumnWidth(bigLines);
  assert.ok(width >= 20);
});

test('createRefIndex + refPresentationFromIndex matches refPresentation', () => {
  const { createRefIndex, refPresentation, refPresentationFromIndex } = loadSource('src/webview/refPresentation.ts');
  const branches = [
    { name: 'main', isRemote: false },
    { name: 'feature/auth', isRemote: false },
    { name: 'origin/main', isRemote: true },
    { name: 'upstream/dev', isRemote: true },
  ];
  const index = createRefIndex(branches);
  for (const ref of ['HEAD -> main', 'HEAD', 'main', 'feature/auth', 'origin/main', 'upstream/HEAD', 'tag: v1.0']) {
    assert.deepEqual(
      { ...refPresentationFromIndex(ref, index) },
      { ...refPresentation(ref, branches) },
    );
  }
});

test('GitCliService cancels on abort and keeps the search lane independent from the default queue', async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'jetlog-cancel-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const { GitCliService, GitCancelledError } = loadSource('src/git/gitService.ts');
  const git = new GitCliService(root);
  await git.run(['init', '-b', 'main']);
  await git.run(['config', 'user.name', 'Test']);
  await git.run(['config', 'user.email', 'test@example.com']);
  // 屏蔽全局钩子，避免提交时触发用户机器上的其他工具
  await git.run(['config', 'core.hooksPath', path.join(root, 'no-hooks')]);

  // 足够大的文件：git log -p 生成它的完整 diff 需要明显时间，保证取消发生在命令运行期间
  const big = Array.from({ length: 400_000 }, (_, i) => `line ${i} ${'x'.repeat(60)}`).join('\n') + '\n';
  await fs.writeFile(path.join(root, 'big.txt'), big);
  await git.run(['add', '.']);
  await git.run(['commit', '-m', 'init']);

  // 排队期间已取消：直接拒绝，不拉起子进程
  await assert.rejects(
    git.run(['log', '--oneline'], undefined, { signal: AbortSignal.abort() }),
    (err) => err instanceof GitCancelledError,
  );

  // 运行期间取消：终止子进程并以 GitCancelledError 拒绝
  const controller = new AbortController();
  const running = git.run(['log', '-p', 'main'], undefined, { signal: controller.signal });
  // 让队列里的 exec 拉起子进程（exec 在队列的微任务里启动）
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(running, (err) => err instanceof GitCancelledError);

  // 取消后队列不被卡死
  assert.match(await git.run(['log', '--oneline']), /init/);

  // 检索通道不等待默认通道：默认通道在生成大 diff 时，检索通道的短命令先完成
  const order = [];
  const slow = git.run(['log', '-p', 'main']).then((out) => { order.push('default'); return out; });
  const fast = git.run(['log', '--oneline', '-n', '1'], undefined, { lane: 'search' }).then((out) => { order.push('search'); return out; });
  await Promise.all([slow, fast]);
  assert.deepEqual(order, ['search', 'default']);
  assert.match(await fast, /init/);

  // 同一通道内仍然串行：后发的检索命令排在先发的检索命令之后
  const searchOrder = [];
  const first = git.run(['log', '-p', 'main'], undefined, { lane: 'search' }).then(() => { searchOrder.push('first'); });
  const second = git.run(['log', '--oneline'], undefined, { lane: 'search' }).then(() => { searchOrder.push('second'); });
  await Promise.all([first, second]);
  assert.deepEqual(searchOrder, ['first', 'second']);
});

test('parseBlame supports compact --porcelain output and GitContentProvider deduplicates concurrent reads and enforces byte budget', async () => {
  const { parseBlame } = loadSource('src/git/blame.ts');
  const sha = 'b'.repeat(40);
  const compactPorcelain = [
    `${sha} 1 1 2`,
    'author Alice',
    'author-time 1748908800',
    'summary feat: compact porcelain',
    'filename src/app.ts',
    '\tconst a = 1;',
    `${sha} 2 2`,
    '\tconst b = 2;',
    '',
  ].join('\n');
  const parsed = parseBlame(compactPorcelain);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[1].author, 'Alice');
  assert.equal(parsed[1].date, '2025-06-03');
  assert.equal(parsed[1].summary, 'feat: compact porcelain');
  assert.equal(parsed[1].filename, 'src/app.ts');

  const { GitContentProvider } = loadSource('src/provider/gitContentProvider.ts', {});
  let calls = 0;
  const provider = new GitContentProvider();
  provider.bind({
    root: '/repo-dedup',
    async run(args) {
      calls++;
      await new Promise((r) => setTimeout(r, 10));
      return args[1].includes('big-') ? 'x'.repeat(1024 * 1024) : 'hello';
    },
  });
  const uri = { path: '/same.ts', query: `sha=${sha}` };
  const [r1, r2] = await Promise.all([
    provider.provideTextDocumentContent(uri),
    provider.provideTextDocumentContent(uri),
  ]);
  assert.equal(r1, 'hello');
  assert.equal(r2, 'hello');
  assert.equal(calls, 1, 'concurrent reads for same immutable blob should share one git show call');

  // Byte budget (24 MB) should evict older 1 MB blobs before hitting 64-entry limit
  for (let i = 0; i < 30; i++) {
    await provider.provideTextDocumentContent({ path: `/big-${i}.ts`, query: `sha=${sha}` });
  }
  assert.ok(provider.cache.size <= 24, `expected byte-budgeted cache <= 24 entries, got ${provider.cache.size}`);
  provider.dispose();
});
