const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { loadSource } = require('./helpers.cjs');

const { GitCliService } = loadSource('src/git/gitService.ts');
const {
  addToGitignore,
  commitChanges,
  getCommitMessageHistory,
  getLastCommit,
  getRepoSummary,
  getWorkingStatus,
  parsePorcelainStatus,
  rollbackFiles,
  stashFiles,
} = loadSource('src/git/commit.ts');

function toPlain(value) {
  return JSON.parse(JSON.stringify(value));
}

async function createRepo(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'jetlog-commit-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = new GitCliService(root);
  await git.run(['init', '-b', 'main']);
  await git.run(['config', 'user.name', 'Test User']);
  await git.run(['config', 'user.email', 'test@example.com']);
  return { root, git };
}

test('parsePorcelainStatus parses modified, renamed, unversioned, and conflicted entries with Unicode paths', () => {
  const raw = [
    ' M src/app.ts',
    'MM src/both.ts',
    'A  src/new.ts',
    ' D src/gone.ts',
    'R  src/新 名称.ts',
    'src/旧 名称.ts',
    '?? untracked/文件.txt',
    'UU src/conflict.ts',
    '!! ignored.log',
    '',
  ].join('\0');

  const items = parsePorcelainStatus(raw);
  const byPath = new Map(items.map((item) => [item.path, item]));

  assert.equal(items.length, 7);
  assert.equal(byPath.get('src/app.ts').status, 'M');
  assert.equal(byPath.get('src/app.ts').staged, false);
  assert.equal(byPath.get('src/app.ts').unstaged, true);

  assert.equal(byPath.get('src/both.ts').staged, true);
  assert.equal(byPath.get('src/both.ts').unstaged, true);

  assert.equal(byPath.get('src/new.ts').status, 'A');
  assert.equal(byPath.get('src/gone.ts').status, 'D');

  assert.equal(byPath.get('src/新 名称.ts').status, 'R');
  assert.equal(byPath.get('src/新 名称.ts').oldPath, 'src/旧 名称.ts');

  assert.equal(byPath.get('untracked/文件.txt').status, '?');
  assert.equal(byPath.get('untracked/文件.txt').unversioned, true);

  assert.equal(byPath.get('src/conflict.ts').status, 'U');
  assert.equal(byPath.has('ignored.log'), false);
});

test('commitChanges commits only checked tracked and unversioned files without touching unchecked staged files', async (t) => {
  const { root, git } = await createRepo(t);
  await fs.writeFile(path.join(root, 'a.txt'), 'a-v1\n');
  await fs.writeFile(path.join(root, 'b.txt'), 'b-v1\n');
  await git.run(['add', '.']);
  await git.run(['commit', '-m', 'init']);

  // b.txt 已在暂存区但不勾选；a.txt 在工作区修改并勾选；c.txt 未跟踪并勾选；d.txt 未跟踪不勾选
  await fs.writeFile(path.join(root, 'b.txt'), 'b-staged\n');
  await git.run(['add', 'b.txt']);
  await fs.writeFile(path.join(root, 'a.txt'), 'a-v2\n');
  await fs.writeFile(path.join(root, 'c.txt'), 'c-new\n');
  await fs.writeFile(path.join(root, 'd.txt'), 'd-untracked\n');

  const res = await commitChanges(git, ['a.txt', 'c.txt'], 'feat: partial commit', {
    amend: false,
    signoff: true,
    author: 'Other Dev <other@example.com>',
    noVerify: false,
    push: false,
  });

  assert.equal(res.pushed, false);
  assert.equal(res.hash.length, 40);

  // HEAD 包含 a.txt v2 和 c.txt，b.txt 仍是 v1
  assert.equal(await git.run(['show', 'HEAD:a.txt']), 'a-v2\n');
  assert.equal(await git.run(['show', 'HEAD:c.txt']), 'c-new\n');
  assert.equal(await git.run(['show', 'HEAD:b.txt']), 'b-v1\n');

  // 作者与 signoff 生效
  const meta = await git.run(['log', '-1', '--format=%an <%ae>%n%B']);
  assert.match(meta, /^Other Dev <other@example\.com>/);
  assert.match(meta, /Signed-off-by: Test User <test@example\.com>/);

  // 未勾选的已暂存 b.txt 和未跟踪 d.txt 保持原状
  const remaining = await getWorkingStatus(git);
  assert.deepEqual(
    toPlain(remaining.map((r) => [r.path, r.xy])),
    [
      ['b.txt', 'M '],
      ['d.txt', '??'],
    ],
  );
});

test('commitChanges supports unborn HEAD initial commit and keeps unrelated staged files intact', async (t) => {
  const { root, git } = await createRepo(t);
  await fs.writeFile(path.join(root, 'first.txt'), 'hello\n');
  await fs.writeFile(path.join(root, 'later.txt'), 'staged-later\n');
  await git.run(['add', 'later.txt']);

  const summaryBefore = await getRepoSummary(git);
  assert.equal(summaryBefore.hasHead, false);

  const res = await commitChanges(git, ['first.txt'], 'chore: initial commit', {
    amend: false,
    signoff: false,
    author: '',
    noVerify: false,
    push: false,
  });

  assert.equal(res.hash.length, 40);
  assert.equal(await git.run(['show', 'HEAD:first.txt']), 'hello\n');
  const status = await getWorkingStatus(git);
  assert.deepEqual(
    toPlain(status.map((s) => [s.path, s.xy])),
    [['later.txt', 'A ']],
  );
});

test('commitChanges amend supports message-only reword without leaking staged changes, and amend with files', async (t) => {
  const { root, git } = await createRepo(t);
  await fs.writeFile(path.join(root, 'a.txt'), 'v1\n');
  await fs.writeFile(path.join(root, 'b.txt'), 'v1\n');
  await git.run(['add', '.']);
  await git.run(['commit', '-m', 'original message']);

  await fs.writeFile(path.join(root, 'b.txt'), 'staged-change\n');
  await git.run(['add', 'b.txt']);

  // 0 文件 Amend：仅修改提交消息，不把已暂存的 b.txt 带进去
  await commitChanges(git, [], 'reworded message', {
    amend: true,
    signoff: false,
    author: '',
    noVerify: false,
    push: false,
  });

  const last = await getLastCommit(git);
  assert.equal(last.subject, 'reworded message');
  assert.equal(await git.run(['show', 'HEAD:b.txt']), 'v1\n');

  // 带文件 Amend：合并进最近一次提交
  await commitChanges(git, ['b.txt'], 'reworded + b', {
    amend: true,
    signoff: false,
    author: '',
    noVerify: false,
    push: false,
  });
  assert.equal(await git.run(['show', 'HEAD:b.txt']), 'staged-change\n');
  const history = await getCommitMessageHistory(git, 10);
  assert.equal(history.length, 1);
  assert.equal(history[0].subject, 'reworded + b');
});

test('commitChanges cleans up intent-to-add on hook failure and respects noVerify', async (t) => {
  const { root, git } = await createRepo(t);
  await fs.writeFile(path.join(root, 'a.txt'), 'v1\n');
  await git.run(['add', '.']);
  await git.run(['commit', '-m', 'init']);

  // 安装必然失败的 pre-commit hook
  const hookPath = path.join(root, '.git', 'hooks', 'pre-commit');
  await fs.writeFile(hookPath, '#!/bin/sh\necho "blocked by hook" >&2\nexit 1\n');
  await fs.chmod(hookPath, 0o755);

  await fs.writeFile(path.join(root, 'new.txt'), 'hello\n');

  await assert.rejects(
    commitChanges(git, ['new.txt'], 'try commit', {
      amend: false,
      signoff: false,
      author: '',
      noVerify: false,
      push: false,
    }),
    /blocked by hook/,
  );

  // 失败后 new.txt 必须恢复为纯未跟踪 ??，不能残留 intent-to-add
  const statusAfterFail = await getWorkingStatus(git);
  assert.deepEqual(
    toPlain(statusAfterFail.map((s) => [s.path, s.xy])),
    [['new.txt', '??']],
  );

  // 关闭 Run Git hooks (noVerify: true) 可顺利提交
  await commitChanges(git, ['new.txt'], 'skip hooks', {
    amend: false,
    signoff: false,
    author: '',
    noVerify: true,
    push: false,
  });
  assert.equal(await git.run(['show', 'HEAD:new.txt']), 'hello\n');
});

test('rollbackFiles reverts tracked, renamed, staged-added, and optional unversioned files', async (t) => {
  const { root, git } = await createRepo(t);
  await fs.writeFile(path.join(root, 'mod.txt'), 'orig\n');
  await fs.writeFile(path.join(root, 'ren-old.txt'), 'rename-me\n');
  await fs.writeFile(path.join(root, 'del.txt'), 'keep-me\n');
  await git.run(['add', '.']);
  await git.run(['commit', '-m', 'init']);

  await fs.writeFile(path.join(root, 'mod.txt'), 'changed\n');
  await git.run(['mv', 'ren-old.txt', 'ren-new.txt']);
  await fs.rm(path.join(root, 'del.txt'));
  await fs.writeFile(path.join(root, 'staged-new.txt'), 'added\n');
  await git.run(['add', 'staged-new.txt']);
  await fs.writeFile(path.join(root, 'untracked.txt'), 'temp\n');

  // 不删除新增文件时，staged-new 和 untracked 保留磁盘副本
  await rollbackFiles(git, ['mod.txt', 'ren-new.txt', 'del.txt', 'staged-new.txt', 'untracked.txt'], {
    deleteUnversioned: false,
  });

  assert.equal(await fs.readFile(path.join(root, 'mod.txt'), 'utf8'), 'orig\n');
  assert.equal(await fs.readFile(path.join(root, 'ren-old.txt'), 'utf8'), 'rename-me\n');
  assert.equal(await fs.readFile(path.join(root, 'del.txt'), 'utf8'), 'keep-me\n');
  await assert.rejects(fs.access(path.join(root, 'ren-new.txt')));

  const afterSoft = await getWorkingStatus(git);
  assert.deepEqual(
    toPlain(afterSoft.map((s) => [s.path, s.xy])),
    [
      ['staged-new.txt', '??'],
      ['untracked.txt', '??'],
    ],
  );

  // deleteUnversioned: true 时清理未跟踪文件
  await rollbackFiles(git, ['staged-new.txt', 'untracked.txt'], { deleteUnversioned: true });
  assert.deepEqual(toPlain(await getWorkingStatus(git)), []);
});

test('stashFiles stashes selected files including unversioned and addToGitignore avoids duplicates', async (t) => {
  const { root, git } = await createRepo(t);
  await fs.writeFile(path.join(root, 'a.txt'), 'v1\n');
  await fs.writeFile(path.join(root, 'b.txt'), 'v1\n');
  await git.run(['add', '.']);
  await git.run(['commit', '-m', 'init']);

  await fs.writeFile(path.join(root, 'a.txt'), 'v2\n');
  await fs.writeFile(path.join(root, 'b.txt'), 'v2\n');
  await fs.writeFile(path.join(root, 'temp.log'), 'log\n');

  await stashFiles(git, ['a.txt', 'temp.log'], 'wip a and log');
  const remaining = await getWorkingStatus(git);
  assert.deepEqual(
    toPlain(remaining.map((s) => s.path)),
    ['b.txt'],
  );

  const stashList = await git.run(['stash', 'list']);
  assert.match(stashList, /wip a and log/);

  const added1 = await addToGitignore(root, ['temp.log', 'dist/']);
  const added2 = await addToGitignore(root, ['temp.log', '.env']);
  assert.equal(added1, 2);
  assert.equal(added2, 1);
  const gi = await fs.readFile(path.join(root, '.gitignore'), 'utf8');
  assert.equal(gi, 'temp.log\ndist/\n.env\n');
});
