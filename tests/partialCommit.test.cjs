const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { loadSource } = require('./helpers.cjs');

const { computeDiffChanges } = loadSource('src/git/diffHunks.ts');
const { buildPartialText } = loadSource('src/webview/partialCommit.ts');
const { GitCliService } = loadSource('src/git/gitService.ts');
const { commitPartialChange, commitSelectedFiles, getWorkingStatus } = loadSource('src/git/commit.ts');

test('buildPartialText commits only the selected block or modified line pairs', () => {
  const original = 'l0\nl1\nl2\nl3\nl4\n';
  const modified = 'l0\nL1\nl2\nnew-a\nnew-b\nl4\n';
  const changes = computeDiffChanges(original, modified);
  assert.equal(changes.length, 2);

  // 整块提交第一个代码块（替换 l1 -> L1）
  assert.equal(
    buildPartialText(original, modified, changes, { wholeChanges: new Set([0]) }),
    'l0\nL1\nl2\nl3\nl4\n',
  );
  // 整块提交第二个代码块（把 l3 替换为 new-a / new-b）
  assert.equal(
    buildPartialText(original, modified, changes, { wholeChanges: new Set([1]) }),
    'l0\nl1\nl2\nnew-a\nnew-b\nl4\n',
  );
  // 只选中替换块中新增的对应行：按相对位置替换 l3，多出来的 new-b 不提交
  const insertLines = new Set([3]);
  assert.equal(
    buildPartialText(original, modified, changes, { modifiedLines: insertLines }),
    'l0\nl1\nl2\nnew-a\nl4\n',
  );
  // 只选中替换块中的修改行
  const replaceLines = new Set([1]);
  assert.equal(
    buildPartialText(original, modified, changes, { modifiedLines: replaceLines }),
    'l0\nL1\nl2\nl3\nl4\n',
  );
  // 未选中任何行时保持原始内容
  assert.equal(buildPartialText(original, modified, changes, {}), original);

  // 纯删除块只支持整块提交
  const deleted = 'l0\nl2\nl4\n';
  const deleteChanges = computeDiffChanges(original, deleted);
  assert.equal(buildPartialText(original, deleted, deleteChanges, { wholeChanges: new Set([0]) }), 'l0\nl2\nl3\nl4\n');
  assert.equal(buildPartialText(original, deleted, deleteChanges, {}), original);

  // 保留 CRLF 换行
  const crlfOriginal = 'a\r\nb\r\nc\r\n';
  const crlfModified = 'a\r\nB\r\nc\r\n';
  const crlfChanges = computeDiffChanges(crlfOriginal, crlfModified);
  assert.equal(
    buildPartialText(crlfOriginal, crlfModified, crlfChanges, { wholeChanges: new Set([0]) }),
    'a\r\nB\r\nc\r\n',
  );
});

test('commitPartialChange commits selected changes via a temporary index without disturbing other files', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'jetlog-partial-commit-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = new GitCliService(root);
  await git.run(['init', '-b', 'main']);
  await git.run(['config', 'user.name', 'Test User']);
  await git.run(['config', 'user.email', 'test@example.com']);
  await fs.writeFile(path.join(root, 'a.txt'), 'one\ntwo\nthree\n');
  await fs.writeFile(path.join(root, 'other.txt'), 'other\n');
  await git.run(['add', '.']);
  await git.run(['commit', '-m', 'init']);

  // 工作区同时修改 a.txt 的两处以及 other.txt；真实暂存区里还有 other.txt 的预暂存更改
  const modified = 'ONE\ntwo\nTHREE\n';
  await fs.writeFile(path.join(root, 'a.txt'), modified);
  await fs.writeFile(path.join(root, 'other.txt'), 'other staged\n');
  await git.run(['add', 'other.txt']);

  const original = 'one\ntwo\nthree\n';
  const changes = computeDiffChanges(original, modified);
  // 只提交第二个代码块（three -> THREE）
  const partial = buildPartialText(original, modified, changes, { wholeChanges: new Set([1]) });
  assert.equal(partial, 'one\ntwo\nTHREE\n');

  const result = await commitPartialChange(git, 'a.txt', partial, 'feat: partial commit', {
    amend: false,
    signoff: false,
    author: '',
    noVerify: false,
    push: false,
  });
  assert.match(result.shortHash, /^[0-9a-f]{7}$/);

  assert.equal(await git.run(['show', 'HEAD:a.txt']), 'one\ntwo\nTHREE\n');
  // 工作区文件保持完整修改
  assert.equal(await fs.readFile(path.join(root, 'a.txt'), 'utf8'), modified);
  // other.txt 的暂存内容不受临时 index 影响
  assert.equal(await git.run(['show', ':other.txt']), 'other staged\n');

  const status = await getWorkingStatus(git);
  const a = status.find((item) => item.path === 'a.txt');
  assert.ok(a, 'a.txt should still have uncommitted changes');
  assert.equal(a.staged, false);
  assert.equal(a.unstaged, true);
  const other = status.find((item) => item.path === 'other.txt');
  assert.ok(other?.staged, 'other.txt remains staged');

  // 再提交未选中的第一个代码块，最终与工作区一致
  const second = buildPartialText('one\ntwo\nTHREE\n', modified, computeDiffChanges('one\ntwo\nTHREE\n', modified), {
    wholeChanges: new Set([0]),
  });
  assert.equal(second, modified);
  await commitPartialChange(git, 'a.txt', second, 'feat: remaining change', {
    amend: false,
    signoff: false,
    author: '',
    noVerify: false,
    push: false,
  });
  assert.equal(await git.run(['show', 'HEAD:a.txt']), modified);
  const after = await getWorkingStatus(git);
  assert.equal(after.some((item) => item.path === 'a.txt'), false);
});

test('commitPartialChange supports new files and rejects unsupported deletions', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'jetlog-partial-new-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = new GitCliService(root);
  await git.run(['init', '-b', 'main']);
  await git.run(['config', 'user.name', 'Test User']);
  await git.run(['config', 'user.email', 'test@example.com']);
  await fs.writeFile(path.join(root, 'keep.txt'), 'keep\n');
  await git.run(['add', '.']);
  await git.run(['commit', '-m', 'init']);

  await fs.writeFile(path.join(root, 'new.txt'), 'first\nsecond\n');
  await commitPartialChange(git, 'new.txt', 'first\n', 'feat: add first line only', {
    amend: false,
    signoff: false,
    author: '',
    noVerify: false,
    push: false,
  });
  assert.equal(await git.run(['show', 'HEAD:new.txt']), 'first\n');
  assert.equal(await fs.readFile(path.join(root, 'new.txt'), 'utf8'), 'first\nsecond\n');

  await fs.rm(path.join(root, 'keep.txt'));
  await assert.rejects(
    () => commitPartialChange(git, 'keep.txt', '', 'remove file', {
      amend: false,
      signoff: false,
      author: '',
      noVerify: false,
      push: false,
    }),
    /仅支持对修改或新增的文件/,
  );
});

test('commitSelectedFiles mixes whole files and block-selected files in one commit', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'jetlog-mixed-commit-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = new GitCliService(root);
  await git.run(['init', '-b', 'main']);
  await git.run(['config', 'user.name', 'Test User']);
  await git.run(['config', 'user.email', 'test@example.com']);
  await fs.writeFile(path.join(root, 'a.txt'), 'one\ntwo\nthree\n');
  await fs.writeFile(path.join(root, 'b.txt'), 'b\n');
  await git.run(['add', '.']);
  await git.run(['commit', '-m', 'init']);

  const modifiedA = 'ONE\ntwo\nTHREE\n';
  await fs.writeFile(path.join(root, 'a.txt'), modifiedA);
  await fs.writeFile(path.join(root, 'b.txt'), 'B\n');
  await fs.writeFile(path.join(root, 'untracked.txt'), 'u\n');

  // a.txt 只提交第一个代码块（one -> ONE），b.txt 整文件提交
  const partialA = buildPartialText('one\ntwo\nthree\n', modifiedA, computeDiffChanges('one\ntwo\nthree\n', modifiedA), {
    wholeChanges: new Set([0]),
  });
  assert.equal(partialA, 'ONE\ntwo\nthree\n');

  const result = await commitSelectedFiles(
    git,
    [{ path: 'a.txt', partialText: partialA }, { path: 'b.txt' }],
    'feat: mixed partial and whole files',
    { amend: false, signoff: false, author: '', noVerify: false, push: false },
  );
  assert.match(result.shortHash, /^[0-9a-f]{7}$/);
  assert.equal(await git.run(['show', 'HEAD:a.txt']), partialA);
  assert.equal(await git.run(['show', 'HEAD:b.txt']), 'B\n');
  // 未选中的修改与未跟踪文件保持原样
  assert.equal(await fs.readFile(path.join(root, 'a.txt'), 'utf8'), modifiedA);
  assert.equal(await fs.readFile(path.join(root, 'untracked.txt'), 'utf8'), 'u\n');
  const status = await git.run(['status', '--porcelain']);
  assert.equal(status.trim(), 'M a.txt\n?? untracked.txt');
});
