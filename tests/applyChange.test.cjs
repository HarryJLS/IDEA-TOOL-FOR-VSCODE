const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadSource } = require('./helpers.cjs');

const { computeDiffChanges } = loadSource('src/git/diffHunks.ts');
const { applyChangeFromOriginal } = loadSource('src/webview/applyChange.ts');

test('applyChangeFromOriginal replaces a changed block with the left version', () => {
  const original = 'l0\nl1\nl2\nl3\nl4\n';
  const modified = 'l0\nL1\nl2\nnew-a\nnew-b\nl4\n';
  const changes = computeDiffChanges(original, modified);
  assert.equal(changes.length, 2);

  // 第一块：l1 → L1，用左侧 l1 覆盖回右侧
  assert.equal(
    applyChangeFromOriginal(original, modified, changes[0]),
    'l0\nl1\nl2\nnew-a\nnew-b\nl4\n',
  );
  // 第二块：l3 → new-a/new-b，用左侧 l3 覆盖回右侧
  assert.equal(
    applyChangeFromOriginal(original, modified, changes[1]),
    'l0\nL1\nl2\nl3\nl4\n',
  );
});

test('applyChangeFromOriginal removes inserted lines and restores deleted lines', () => {
  const original = 'a\nc';
  const modified = 'a\nb\nc';
  const inserted = computeDiffChanges(original, modified);
  assert.equal(applyChangeFromOriginal(original, modified, inserted[0]), 'a\nc');

  const deleted = computeDiffChanges(modified, original);
  assert.equal(applyChangeFromOriginal(modified, original, deleted[0]), 'a\nb\nc');
});

test('applyChangeFromOriginal handles end-of-file deletions without leaving extra blank lines', () => {
  const original = 'a';
  const modified = 'a\nb';
  const changes = computeDiffChanges(original, modified);
  assert.equal(changes.length, 1);
  assert.equal(applyChangeFromOriginal(original, modified, changes[0]), 'a');

  // 左侧只有空行时替换右侧块，保留末尾换行
  const originalBlank = 'a\n';
  const modifiedLine = 'a\nb';
  const blankChanges = computeDiffChanges(originalBlank, modifiedLine);
  assert.equal(blankChanges.length, 1);
  assert.equal(applyChangeFromOriginal(originalBlank, modifiedLine, blankChanges[0]), 'a\n');

  // 删除文件末尾新增的多行
  const originalSingle = 'a';
  const modifiedMany = 'a\nb\nc';
  const manyChanges = computeDiffChanges(originalSingle, modifiedMany);
  assert.equal(applyChangeFromOriginal(originalSingle, modifiedMany, manyChanges[0]), 'a');
});

test('applyChangeFromOriginal restores deleted lines at end of file', () => {
  const original = 'a\nX';
  const modified = 'a';
  const changes = computeDiffChanges(original, modified);
  assert.equal(changes.length, 1);
  assert.equal(applyChangeFromOriginal(original, modified, changes[0]), 'a\nX');
});

test('applyChangeFromOriginal preserves CRLF line endings', () => {
  const original = 'a\r\nB\r\nc\r\n';
  const modified = 'a\r\nb\r\nc\r\n';
  const changes = computeDiffChanges(original, modified);
  assert.equal(changes.length, 1);
  assert.equal(applyChangeFromOriginal(original, modified, changes[0]), original);
});

test('applying every block in reverse order restores the original file exactly', () => {
  const original = 'line1\nline2\nline3\nline4\nline5\n';
  const modified = 'line1\nchanged2\nline3\nline4\nadded-a\nadded-b\n';
  const changes = computeDiffChanges(original, modified);
  assert.ok(changes.length >= 2);
  let current = modified;
  for (let index = changes.length - 1; index >= 0; index--) {
    current = applyChangeFromOriginal(original, current, changes[index]);
  }
  assert.equal(current, original);
});
