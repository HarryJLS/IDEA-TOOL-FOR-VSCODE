const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { loadSource } = require('./helpers.cjs');

const { GitCliService } = loadSource('src/git/gitService.ts');
const { blameFile, parseBlame } = loadSource('src/git/blame.ts');

test('blame follows renamed Unicode paths and maps unsaved edits to current line numbers', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'jetlog-blame-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = new GitCliService(root);
  await git.run(['init', '-b', 'main']);
  await git.run(['config', 'user.name', '测试 Author']);
  await git.run(['config', 'user.email', 'author@example.test']);
  const original = '旧 文件.txt';
  const renamed = '-新 文件.txt';
  const contents = 'first\n\tmetadata-like author test\n\nlast\n';
  await fs.writeFile(path.join(root, original), contents);
  await git.run(['add', '--', original]);
  await git.run(['commit', '-m', 'initial <message>']);
  const firstHash = (await git.run(['rev-parse', 'HEAD'])).trim();
  await git.run(['mv', '--', original, renamed]);
  await git.run(['commit', '-m', 'rename']);

  const clean = await blameFile(git, renamed, contents);
  assert.equal(clean.length, 4);
  assert.ok(clean.every((line) => line.hash === firstHash && !line.uncommitted));
  assert.equal(clean[0].author, '测试 Author');
  assert.equal(clean[0].summary, 'initial <message>');
  assert.equal(clean[0].filename, original, 'selection must use the filename at the attributed commit');
  assert.match(clean[0].date, /^\d{4}-\d{2}-\d{2}$/);

  const dirty = await blameFile(git, renamed, 'inserted\nfirst\n\tmetadata-like author test\n\nchanged');
  assert.equal(dirty.length, 5);
  assert.equal(dirty[0].uncommitted, true);
  assert.equal(dirty[1].hash, firstHash);
  assert.equal(dirty[1].line, 1);
  assert.equal(dirty[3].hash, firstHash);
  assert.equal(dirty[4].uncommitted, true);
  assert.equal(await fs.readFile(path.join(root, renamed), 'utf8'), contents);

  const empty = await blameFile(git, renamed, '');
  assert.equal(empty.length, 0);
  await assert.rejects(blameFile(git, 'not-tracked.txt', 'new\n'));
  assert.equal((await git.run(['rev-parse', 'HEAD'])).trim().length, 40);
});

test('porcelain parser ignores code that resembles metadata and supports SHA-256', () => {
  const hash = 'a'.repeat(64);
  const lines = parseBlame(`${hash} 7 2 1\nauthor Alice\nauthor-time 0\nsummary example\nfilename a.txt\n\tauthor Bob\n`);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].hash, hash);
  assert.equal(lines[0].line, 1);
  assert.equal(lines[0].author, 'Alice');
  assert.equal(lines[0].date, '1970-01-01');
  assert.equal(lines[0].filename, 'a.txt');
  assert.equal(parseBlame(`${hash} 1 1\nauthor incomplete\n`).length, 0);
});

test('quoted historical paths decode Unicode bytes and escaped quotes', () => {
  const hash = 'a'.repeat(40);
  const encoded = String.raw`"src/\344\270\255 \"file\"\t.txt"`;
  const [line] = parseBlame(`${hash} 1 1\nauthor Alice\nfilename ${encoded}\n\tcode\n`);
  assert.equal(line.filename, 'src/中 "file"\t.txt');
});
