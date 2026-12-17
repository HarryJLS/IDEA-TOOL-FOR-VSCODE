import type { DiffChange } from '../diffTypes';

export type DiffChangeKind = 'inserted' | 'deleted' | 'changed';

export function diffChangeKind(change: DiffChange): DiffChangeKind {
  if (change.originalStart === change.originalEnd) return 'inserted';
  if (change.modifiedStart === change.modifiedEnd) return 'deleted';
  return 'changed';
}

export function countDiffStats(changes: readonly DiffChange[]): { added: number; deleted: number } {
  let added = 0;
  let deleted = 0;
  for (const change of changes) {
    deleted += change.originalEnd - change.originalStart;
    added += change.modifiedEnd - change.modifiedStart;
  }
  return { added, deleted };
}

export function changeAtLine(changes: readonly DiffChange[], line: number, original: boolean): number {
  const start = original ? 'originalStart' : 'modifiedStart';
  const end = original ? 'originalEnd' : 'modifiedEnd';
  return changes.findIndex(change => line >= change[start] && line < Math.max(change[end], change[start] + 1));
}

/** 保留显式定位的块索引，空范围在 EOF 处的光标被编辑器裁剪后仍可正确跨过边界。 */
export function adjacentChangeIndex(changes: readonly DiffChange[], selected: number, line: number, original: boolean, delta: -1 | 1): number {
  if (selected >= 0 && selected < changes.length) return selected + delta;
  const start = original ? 'originalStart' : 'modifiedStart';
  const end = original ? 'originalEnd' : 'modifiedEnd';
  if (delta > 0) return changes.findIndex(change => change[start] > line);
  for (let i = changes.length - 1; i >= 0; i--) if (changes[i][end] <= line) return i;
  return -1;
}

/** 连续代码行之间的分段映射：相同行平移，变更块按各自高度插值。O(log n)。 */
export function mapDiffLine(changes: readonly DiffChange[], line: number, original: boolean): number {
  const start = original ? 'originalStart' : 'modifiedStart';
  const end = original ? 'originalEnd' : 'modifiedEnd';
  const otherStart = original ? 'modifiedStart' : 'originalStart';
  const otherEnd = original ? 'modifiedEnd' : 'originalEnd';
  let lo = 0;
  let hi = changes.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (changes[mid][start] <= line) lo = mid + 1;
    else hi = mid;
  }
  if (!lo) return line;
  const change = changes[lo - 1];
  if (line >= change[end]) return line + change[otherEnd] - change[end];
  const fraction = (line - change[start]) / Math.max(1, change[end] - change[start]);
  return change[otherStart] + fraction * (change[otherEnd] - change[otherStart]);
}

/** 只绘制两侧可视区涉及的变更块，避免每帧构造整份文件的 SVG。 */
export function visibleDiffChanges(
  changes: readonly DiffChange[], originalTop: number, originalBottom: number,
  modifiedTop: number, modifiedBottom: number,
): number[] {
  const indices = new Set<number>();
  for (const [start, end, top, bottom] of [
    ['originalStart', 'originalEnd', originalTop, originalBottom],
    ['modifiedStart', 'modifiedEnd', modifiedTop, modifiedBottom],
  ] as const) {
    let lo = 0;
    let hi = changes.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (changes[mid][end] < top) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < changes.length && changes[i][start] <= bottom; i++) indices.add(i);
  }
  return [...indices].sort((a, b) => a - b);
}
