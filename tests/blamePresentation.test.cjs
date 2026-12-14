const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadSource } = require('./helpers.cjs');
const { blameColumnWidth, blameDateColors, blameLabel } = loadSource('src/git/blamePresentation.ts');

const line = (date, author = 'huangmingbo', uncommitted = false) => ({
  date, author, uncommitted, hash: 'a'.repeat(40), line: 0, summary: '', filename: 'code.ts',
});

test('annotation width follows the longest displayed author, including full-width names', () => {
  assert.equal(blameColumnWidth([line('2025-06-03', 'Jiangls')]), 18);
  assert.equal(blameColumnWidth([line('2025-06-03', 'Jiangls'), line('2025-06-03', 'zhangxiulin')]), 22);
  assert.equal(blameColumnWidth([line('2025-06-03', '中文作者')]), 19);
  assert.equal(blameColumnWidth([line('2025-06-03', 'a'.repeat(100))]), 28);
});

test('annotation shows date then author, keeps full hash out of the label', () => {
  assert.equal(blameLabel(line('2025-06-03')), '2025/6/3   huangmingbo');
  assert.equal(blameLabel(line('2024-12-16', 'zxk')), '2024/12/16 zxk');
  assert.equal(blameLabel(line('2026-12-05', 'author', true)), '尚未提交');
  assert.ok(blameLabel(line('2025-06-03', '一个非常非常非常非常长的中文作者名')).endsWith('…'));
});

test('same dates share colors and newest dates are green in both themes', () => {
  const colors = blameDateColors([
    line('2025-06-03'), line('2024-12-16'), line('2025-06-03', 'another'),
    line('2025-01-09'), line('2026-12-05', 'author', true),
  ]);
  assert.equal(colors.size, 3);
  assert.equal(colors.get('2025-06-03').dark, 'rgb(49, 103, 39)');
  assert.equal(colors.get('2025-06-03').light, 'rgb(180, 221, 154)');
  assert.notEqual(colors.get('2024-12-16').dark, colors.get('2025-01-09').dark);
  assert.notEqual(colors.get('2025-01-09').dark, colors.get('2025-06-03').dark);
  assert.equal(colors.has('2026-12-05'), false);
  assert.equal(blameDateColors([line('2020-01-01')]).get('2020-01-01').dark, 'rgb(49, 103, 39)');
});
