const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { loadSource } = require('./helpers.cjs');

const { normalizeFilter, sameFilter, foldAscii, containsFolded } = loadSource('src/git/logFilter.ts');
const { buildLogArgs, parseLog } = loadSource('src/git/logParser.ts');
const { highlight } = loadSource('src/webview/domUtils.ts');

/** loadSource 在独立 VM 上下文中执行源码，产出的对象原型与测试不同，比较前先转成普通结构 */
const plain = (value) => JSON.parse(JSON.stringify(value));

test('检索条件规整：去掉首尾空白，空串视为不检索，未知范围退回提交信息', () => {
  assert.deepEqual(plain(normalizeFilter('  fix  ', 'message')), { query: 'fix', scope: 'message' });
  assert.deepEqual(plain(normalizeFilter('wuchao', 'author')), { query: 'wuchao', scope: 'author' });
  assert.equal(normalizeFilter('   ', 'author'), null);
  assert.equal(normalizeFilter('', 'message'), null);
  assert.deepEqual(plain(normalizeFilter('x', 'hash')), { query: 'x', scope: 'message' });
});

test('检索条件比较：不检索、范围、检索词任一不同即不相等', () => {
  assert.equal(sameFilter(null, null), true);
  assert.equal(sameFilter(null, { query: 'a', scope: 'message' }), false);
  assert.equal(sameFilter({ query: 'a', scope: 'message' }, null), false);
  assert.equal(sameFilter({ query: 'a', scope: 'message' }, { query: 'a', scope: 'author' }), false);
  assert.equal(sameFilter({ query: 'a', scope: 'author' }, { query: 'a', scope: 'author' }), true);
});

test('buildLogArgs：检索时附带过滤参数，不检索时与原有命令一致', () => {
  const plain = buildLogArgs('main', 0, 200);
  assert.ok(plain.every((arg) => !arg.startsWith('--grep=') && !arg.startsWith('--author=')));
  assert.deepEqual(buildLogArgs('main', 0, 200, null), plain);
  assert.deepEqual(buildLogArgs('main', 0, 200, { query: '', scope: 'message' }), plain);

  // 检索词按字面量传入：以 - 开头、带正则元字符都不会被 git 误解析
  const byMessage = buildLogArgs('main', 200, 200, { query: '-fix(security) [x]*', scope: 'message' });
  assert.ok(byMessage.includes('-i'));
  assert.ok(byMessage.includes('--fixed-strings'));
  assert.ok(byMessage.includes('--grep=-fix(security) [x]*'));
  assert.ok(byMessage.includes('--skip=200'));
  assert.ok(!byMessage.some((arg) => arg.startsWith('--author=')));

  const byAuthor = buildLogArgs('main', 0, 200, { query: 'wuchao', scope: 'author' });
  assert.ok(byAuthor.includes('--author=wuchao'));
  assert.ok(!byAuthor.some((arg) => arg.startsWith('--grep=')));
});

test('highlight：命中片段加标记，其余内容照常转义', () => {
  assert.equal(highlight('Fix: abc fix', 'fix'), '<mark class="hit">Fix</mark>: abc <mark class="hit">fix</mark>');
  assert.equal(highlight('<b>x</b>', 'x'), '&lt;b&gt;<mark class="hit">x</mark>&lt;/b&gt;');
  assert.equal(highlight('a<b', '<b'), 'a<mark class="hit">&lt;b</mark>');
  assert.equal(highlight('<b>x</b>', ''), '&lt;b&gt;x&lt;/b&gt;');
  assert.equal(highlight('没有任何命中', 'zzz'), '没有任何命中');
  // İ 是非 ASCII 字符，不参与大小写折叠，原文里没有小写 i 就不高亮
  assert.equal(highlight('İstanbul', 'i'), 'İstanbul');
});

test('真实仓库：检索由 git 过滤整条历史，分页游标在检索结果上成立', async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'jetlog-filter-')));
  const envKeys = ['GIT_AUTHOR_DATE', 'GIT_COMMITTER_DATE'];
  const savedEnv = envKeys.map((key) => [key, process.env[key]]);
  t.after(async () => {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(root, { recursive: true, force: true });
  });

  const { GitCliService } = loadSource('src/git/gitService.ts');
  const git = new GitCliService(root);
  await git.run(['init', '-b', 'main']);
  await git.run(['config', 'user.name', 'Zhang San']);
  await git.run(['config', 'user.email', 'zhang@example.test']);
  // 屏蔽全局钩子，避免提交时触发用户机器上的其他工具
  await git.run(['config', 'core.hooksPath', path.join(root, 'no-hooks')]);

  // 提交顺序即时间顺序（第 1 条最旧），每条指定不同作者，便于同时验证按提交人检索
  const commits = [
    ['feat: 普通提交 1', 'Zhang San <zhang@example.test>'],
    ['fix(security): 修复 [x]* (json) 1', 'Zhang San <zhang@example.test>'],
    ['feat: bbb', 'Li Si <li@example.test>'],
    ['fix(security): 修复 [x]* (json) 2', 'Li Si <li@example.test>'],
    ['chore: a*b', 'Zhang San <zhang@example.test>'],
    ['fix(security): 修复 [x]* (json) 3', 'Li Si <li@example.test>'],
    ['feat: 普通提交 7', 'Wang Wu <wang@example.test>'],
    ['fix(security): 修复 [x]* (json) 4', 'Zhang San <zhang@example.test>'],
    ['feat: 普通提交 9', 'Wang Wu <wang@example.test>'],
    ['fix: FIX upper', 'Li Si <li@example.test>'],
  ];
  for (let i = 0; i < commits.length; i++) {
    const [subject, author] = commits[i];
    // 固定提交时间，保证 --date-order 下顺序稳定可预期
    const stamp = `2026-01-01T10:${String(i).padStart(2, '0')}:00+08:00`;
    process.env.GIT_AUTHOR_DATE = stamp;
    process.env.GIT_COMMITTER_DATE = stamp;
    await fs.writeFile(path.join(root, 'file.txt'), `${i}\n`);
    await git.run(['add', 'file.txt']);
    await git.run(['commit', '-m', subject, `--author=${author}`]);
  }

  const subjectsOf = async (skip, max, filter) =>
    Array.from(parseLog(await git.run(buildLogArgs('main', skip, max, filter))), (commit) => commit.subject);
  const security = ['fix(security): 修复 [x]* (json) 4', 'fix(security): 修复 [x]* (json) 3',
    'fix(security): 修复 [x]* (json) 2', 'fix(security): 修复 [x]* (json) 1'];

  // 不检索时列出全部历史
  assert.equal((await subjectsOf(0, 100, null)).length, commits.length);

  // 按提交信息检索：命中整条历史，按时间倒序
  const byMessage = { query: 'fix(security)', scope: 'message' };
  assert.deepEqual(await subjectsOf(0, 100, byMessage), security);
  // 忽略大小写
  assert.deepEqual(await subjectsOf(0, 100, { query: 'FIX(SECURITY)', scope: 'message' }), security);
  // 命中正文之外的提交也按提交人过滤
  assert.deepEqual(await subjectsOf(0, 100, { query: '普通提交', scope: 'message' }),
    ['feat: 普通提交 9', 'feat: 普通提交 7', 'feat: 普通提交 1']);

  // 分页：--skip / --max-count 作用在检索结果上，逐页拼接等于完整结果，且不重不漏
  assert.deepEqual(await subjectsOf(0, 2, byMessage), security.slice(0, 2));
  assert.deepEqual(await subjectsOf(2, 2, byMessage), security.slice(2, 4));
  assert.deepEqual(await subjectsOf(4, 2, byMessage), []);
  const paged = [
    ...(await subjectsOf(0, 3, byMessage)),
    ...(await subjectsOf(3, 3, byMessage)),
  ];
  assert.deepEqual(paged, security);

  // 检索词按字面量匹配：a*b 作为正则会命中所有含 b 的提交，这里只应命中字面量本身
  assert.deepEqual(await subjectsOf(0, 100, { query: 'a*b', scope: 'message' }), ['chore: a*b']);

  // 按提交人检索：姓名与邮箱都可命中，忽略大小写
  assert.deepEqual(await subjectsOf(0, 100, { query: 'li si', scope: 'author' }),
    ['fix: FIX upper', 'fix(security): 修复 [x]* (json) 3', 'fix(security): 修复 [x]* (json) 2', 'feat: bbb']);
  assert.deepEqual(await subjectsOf(0, 100, { query: 'ZHANG@EXAMPLE.TEST', scope: 'author' }),
    ['fix(security): 修复 [x]* (json) 4', 'chore: a*b', 'fix(security): 修复 [x]* (json) 1', 'feat: 普通提交 1']);

  // 检索不到任何提交时返回空列表，而不是报错
  assert.deepEqual(await subjectsOf(0, 100, { query: '不存在的检索词', scope: 'message' }), []);
});

test('sameFilter：缺失字段（undefined）与 null 同义，都表示不检索，不再抛错', () => {
  const f = { query: 'a', scope: 'message' };
  assert.equal(sameFilter(undefined, null), true);
  assert.equal(sameFilter(null, undefined), true);
  assert.equal(sameFilter(undefined, undefined), true);
  assert.equal(sameFilter(f, undefined), false);
  assert.equal(sameFilter(undefined, f), false);
  assert.doesNotThrow(() => sameFilter(f, undefined));
});

test('foldAscii / containsFolded：只折叠 ASCII 字母，与 git 在 C locale 下的 -i 口径一致', () => {
  assert.equal(foldAscii('Fix(security) 修复 É'), 'fix(security) 修复 É');
  assert.equal(containsFolded('fix(security): 修复', 'FIX(SECURITY)'), true);
  assert.equal(containsFolded('José', 'josé'), true);
  assert.equal(containsFolded('José', 'JOSÉ'), false, '非 ASCII 大小写不折叠');
  assert.equal(containsFolded('Café', 'cafe'), false, '重音不同不是大小写差异');
});

test('highlight：只折叠 ASCII 大小写，非 ASCII 字符必须原样匹配', () => {
  assert.equal(highlight('Élan', 'é'), 'Élan');
  assert.equal(highlight('Élan', 'É'), '<mark class="hit">É</mark>lan');
  assert.equal(highlight('Café Élan', 'CAFÉ'), 'Café Élan');
  assert.equal(highlight('Café Élan', 'café'), '<mark class="hit">Café</mark> Élan');
  assert.equal(highlight('İstanbul', 'i'), 'İstanbul');
});

test('真实仓库：检索词不在标题 / 作者姓名上时标出命中位置（正文 / 邮箱）', async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'jetlog-matched-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const { GitCliService } = loadSource('src/git/gitService.ts');
  const git = new GitCliService(root);
  await git.run(['init', '-b', 'main']);
  await git.run(['config', 'user.name', 'Zhang San']);
  await git.run(['config', 'user.email', 'zhang@example.test']);
  // 屏蔽全局钩子，避免提交时触发用户机器上的其他工具
  await git.run(['config', 'core.hooksPath', path.join(root, 'no-hooks')]);

  await fs.writeFile(path.join(root, 'a.txt'), 'a\n');
  await git.run(['add', '.']);
  // 检索词只出现在正文里，标题不含
  await git.run(['commit', '-m', 'feat: 标题不含关键词', '-m', '正文里有 OIDC 关键字', '--author=Zhang San <zhang@example.test>']);
  await fs.writeFile(path.join(root, 'b.txt'), 'b\n');
  await git.run(['add', '.']);
  await git.run(['commit', '-m', 'fix: OIDC in subject', '--author=Li Si <li@example.test>']);

  const rows = async (filter) =>
    Array.from(parseLog(await git.run(buildLogArgs('main', 0, 100, filter)), filter), (c) => [c.subject, c.matchedIn ?? '']);

  assert.deepEqual(await rows({ query: 'OIDC', scope: 'message' }), [['fix: OIDC in subject', ''], ['feat: 标题不含关键词', 'body']]);
  // ASCII 大小写不敏感，命中位置判定与 git 一致
  assert.deepEqual(await rows({ query: 'oidc', scope: 'message' }), [['fix: OIDC in subject', ''], ['feat: 标题不含关键词', 'body']]);
  // 按提交人检索：命中邮箱时标 email，命中姓名时不标
  assert.deepEqual(await rows({ query: 'li@example.test', scope: 'author' }), [['fix: OIDC in subject', 'email']]);
  assert.deepEqual(await rows({ query: 'li si', scope: 'author' }), [['fix: OIDC in subject', '']]);
  // 不检索时不标记
  assert.deepEqual(await rows(null), [['fix: OIDC in subject', ''], ['feat: 标题不含关键词', '']]);
});
