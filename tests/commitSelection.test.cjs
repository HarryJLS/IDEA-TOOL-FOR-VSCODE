const assert = require('node:assert/strict');
const { test } = require('node:test');
const plain = value => JSON.parse(JSON.stringify(value));
const { loadSource } = require('./helpers.cjs');

const { computeDiffChanges } = loadSource('src/git/diffHunks.ts');
const {
  buildCommitText,
  changeCheckState,
  commitStateFromSelections,
  createCommitSelection,
  isLineIncluded,
  selectionsFromCommitState,
  serializeCommitSelections,
  summarizeCommitSelection,
  toggleChangeSelection,
  toggleLineSelection,
} = loadSource('src/webview/commitSelection.ts');

test('commit selection defaults to all checked and toggles whole change blocks', () => {
  const original = 'l0\nl1\nl2\nl3\nl4\n';
  const modified = 'l0\nL1\nl2\nnew-a\nnew-b\nl4\n';
  const changes = computeDiffChanges(original, modified);
  const selections = createCommitSelection(changes);
  assert.deepEqual(plain(selections), [null, null]);
  assert.equal(changeCheckState(selections[0]), 'checked');

  // 全部默认勾选时提交内容就是工作区完整内容
  const all = buildCommitText(original, modified, changes, selections);
  assert.equal(all.text, modified);
  assert.deepEqual(plain(all.summary), { blocks: 2, lines: 0, scope: 'block' });

  // 点击整块复选框：取消 / 恢复
  selections[0] = toggleChangeSelection(selections[0]);
  assert.deepEqual([...selections[0]], []);
  assert.equal(changeCheckState(selections[0]), 'unchecked');
  const first = buildCommitText(original, modified, changes, selections);
  assert.equal(first.text, 'l0\nl1\nl2\nnew-a\nnew-b\nl4\n');
  assert.deepEqual(plain(first.summary), { blocks: 1, lines: 0, scope: 'block' });

  selections[0] = toggleChangeSelection(selections[0]);
  assert.equal(selections[0], null);
  assert.equal(buildCommitText(original, modified, changes, selections).text, modified);
});

test('line toggles build partial commits and keep partial blocks marked', () => {
  const original = 'l0\nl1\nl2\nl3\nl4\n';
  const modified = 'l0\nL1\nl2\nnew-a\nnew-b\nl4\n';
  const changes = computeDiffChanges(original, modified);
  // changes[0] = l1 -> L1（第 1 行），changes[1] = l3 -> new-a/new-b（第 3、4 行）
  let selection = toggleLineSelection(changes[1], null, 3);
  assert.deepEqual([...selection], [4]);
  assert.equal(changeCheckState(selection), 'partial');
  assert.equal(isLineIncluded(changes[1], selection, 3), false);
  assert.equal(isLineIncluded(changes[1], selection, 4), true);

  // 只按行选第二块的第 4 行：l3 保留，额外插入 new-b
  const single = buildCommitText(original, modified, changes, [new Set(), selection]);
  assert.equal(single.text, 'l0\nl1\nl2\nl3\nnew-b\nl4\n');
  assert.deepEqual(plain(single.summary), { blocks: 1, lines: 1, scope: 'lines' });

  // 第一块整块、第二块按行：混合范围
  const mixed = buildCommitText(original, modified, changes, [null, selection]);
  assert.equal(mixed.text, 'l0\nL1\nl2\nl3\nnew-b\nl4\n');
  assert.deepEqual(plain(mixed.summary), { blocks: 2, lines: 1, scope: 'mixed' });

  // 取消第二块中未选中的行后再勾回全部行：等价于整块勾选，恢复 null
  selection = toggleLineSelection(changes[1], selection, 3);
  assert.equal(selection, null);
  assert.equal(buildCommitText(original, modified, changes, [null, selection]).text, modified);

  // 单行替换块取消唯一修改行后再勾回，也回到整块状态
  const excluded = toggleLineSelection(changes[0], null, 1);
  assert.deepEqual([...excluded], []);
  assert.equal(changeCheckState(excluded), 'unchecked');
  assert.equal(toggleLineSelection(changes[0], excluded, 1), null);
});

test('pure deletion blocks can only be committed or excluded as a whole', () => {
  const original = 'a\nb\nc\n';
  const deleted = 'a\nc\n';
  const changes = computeDiffChanges(original, deleted);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].modifiedStart, changes[0].modifiedEnd);

  const selections = createCommitSelection(changes);
  assert.equal(buildCommitText(original, deleted, changes, selections).text, deleted);
  // 修改后侧没有可勾选的行，点击行无效
  assert.equal(toggleLineSelection(changes[0], null, 1), null);

  const excluded = [toggleChangeSelection(null)];
  assert.equal(changeCheckState(excluded[0]), 'unchecked');
  const kept = buildCommitText(original, deleted, changes, excluded);
  assert.equal(kept.text, original);
  assert.deepEqual(plain(kept.summary), { blocks: 0, lines: 0, scope: 'none' });
  assert.deepEqual(plain(summarizeCommitSelection(changes, excluded)), { blocks: 0, lines: 0, scope: 'none' });
});

test('new files can include only selected inserted lines', () => {
  const original = '';
  const modified = 'first\nsecond\nthird';
  const changes = computeDiffChanges(original, modified);
  assert.equal(changes.length, 1);
  const selection = toggleLineSelection(changes[0], null, 1);
  assert.deepEqual([...selection], [0, 2]);
  assert.equal(buildCommitText(original, modified, changes, [selection]).text, 'first\nthird');
  // 全部取消后不提交任何内容
  const none = toggleChangeSelection(null);
  assert.equal(buildCommitText(original, modified, changes, [none]).text, '');
  assert.equal(buildCommitText(original, modified, changes, [none]).summary.blocks, 0);
});

test('selection state serializes across the diff page and Commit view boundary', () => {
  const original = 'l0\nl1\nl2\nl3\nl4\n';
  const modified = 'l0\nL1\nl2\nnew-a\nnew-b\nl4\n';
  const changes = computeDiffChanges(original, modified);

  // 整文件默认全选 / 全不选
  assert.deepEqual(plain(serializeCommitSelections(createCommitSelection(changes))), [null, null]);
  assert.deepEqual(plain(selectionsFromCommitState(changes, 'checked')), [null, null]);
  assert.deepEqual(
    plain(selectionsFromCommitState(changes, 'unchecked').map((selection) => [...selection])),
    [[], []],
  );

  // 部分勾选：第一块整块、第二块只保留修改后的第 4 行
  const partial = [null, new Set([4])];
  const serialized = serializeCommitSelections(partial);
  assert.deepEqual(plain(serialized), [null, [4]]);
  assert.equal(commitStateFromSelections(changes, partial), 'partial');

  const restored = selectionsFromCommitState(changes, 'partial', serialized);
  assert.equal(restored[0], null);
  assert.deepEqual([...restored[1]], [4]);
  assert.deepEqual(plain(serializeCommitSelections(restored)), [null, [4]]);

  // 部分选择出错（长度不匹配 / 行号越界）时安全降级
  assert.deepEqual(plain(serializeCommitSelections(selectionsFromCommitState(changes, 'partial', [null]))), [null, null]);
  const sanitized = selectionsFromCommitState(changes, 'partial', [null, [99, 'x', 4]]);
  assert.deepEqual([...sanitized[1]], [4]);

  // 文件级状态推导：全部整块 → checked；无任何包含 → unchecked；其余 → partial
  assert.equal(commitStateFromSelections(changes, [null, null]), 'checked');
  assert.equal(commitStateFromSelections(changes, [new Set(), new Set()]), 'unchecked');
  assert.equal(commitStateFromSelections(changes, [new Set(), new Set([3, 4])]), 'partial');
  assert.equal(commitStateFromSelections([], []), 'unchecked');
});
