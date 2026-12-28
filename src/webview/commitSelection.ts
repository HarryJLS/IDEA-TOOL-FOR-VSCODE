import type { CommitSelectionScope, DiffChange } from '../diffTypes';
import { buildPartialText } from './partialCommit';

/**
 * 单个变更块的提交选择（与 IDEA 对比页的勾选语义一致）：
 * - `null`：整块包含在提交中（默认）；
 * - `Set`：只包含集合中的修改后行号；空集合表示整块排除。
 */
export type ChangeSelection = ReadonlySet<number> | null;

export type CommitCheckState = 'checked' | 'partial' | 'unchecked';

export interface CommitSelectionSummary {
  /** 至少包含一个变更的变更块数量 */
  blocks: number;
  /** 仅按行包含的修改后行数（整块包含的块不计入） */
  lines: number;
  scope: CommitSelectionScope | 'none';
}

/** 打开对比页时默认全部勾选，用户只需取消不想提交的代码块或代码行。 */
export function createCommitSelection(changes: readonly DiffChange[]): ChangeSelection[] {
  return changes.map(() => null);
}

export function changeCheckState(selection: ChangeSelection): CommitCheckState {
  if (selection === null) return 'checked';
  return selection.size === 0 ? 'unchecked' : 'partial';
}

export function isLineIncluded(change: DiffChange, selection: ChangeSelection, line: number): boolean {
  if (line < change.modifiedStart || line >= change.modifiedEnd) return false;
  return selection === null || selection.has(line);
}

/** 切换整个变更块的包含状态：整块包含 ↔ 整块排除；部分选中时点击会重新整块包含。 */
export function toggleChangeSelection(selection: ChangeSelection): ChangeSelection {
  return selection === null ? new Set<number>() : null;
}

/** 切换某个修改后行的包含状态。 */
export function toggleLineSelection(change: DiffChange, selection: ChangeSelection, line: number): ChangeSelection {
  if (line < change.modifiedStart || line >= change.modifiedEnd) return selection;
  const originalLength = change.originalEnd - change.originalStart;
  const modifiedLength = change.modifiedEnd - change.modifiedStart;
  const next = new Set<number>();
  if (selection === null) {
    for (let current = change.modifiedStart; current < change.modifiedEnd; current++) next.add(current);
  } else {
    for (const current of selection) {
      if (current >= change.modifiedStart && current < change.modifiedEnd) next.add(current);
    }
  }
  if (next.has(line)) next.delete(line);
  else next.add(line);
  // 全部修改后行都勾选，且该块没有多出来的删除行时，与整块包含完全等价
  if (next.size === modifiedLength && originalLength <= modifiedLength) return null;
  return next;
}

export function summarizeCommitSelection(
  changes: readonly DiffChange[],
  selections: readonly ChangeSelection[],
): CommitSelectionSummary {
  let blocks = 0;
  let wholeBlocks = 0;
  let lines = 0;
  for (let index = 0; index < changes.length; index++) {
    const selection = selections[index] ?? null;
    if (selection === null) {
      blocks++;
      wholeBlocks++;
    } else if (selection.size > 0) {
      blocks++;
      lines += selection.size;
    }
  }
  const scope: CommitSelectionSummary['scope'] = blocks === 0
    ? 'none'
    : lines === 0
      ? 'block'
      : wholeBlocks === 0
        ? 'lines'
        : 'mixed';
  return { blocks, lines, scope };
}

/** 根据各变更块的勾选状态拼出「仅包含已勾选更改」的完整文件文本。 */
export function buildCommitText(
  originalText: string,
  modifiedText: string,
  changes: readonly DiffChange[],
  selections: readonly ChangeSelection[],
): { text: string; summary: CommitSelectionSummary } {
  const wholeChanges = new Set<number>();
  const modifiedLines = new Set<number>();
  for (let index = 0; index < changes.length; index++) {
    const selection = selections[index] ?? null;
    if (selection === null) {
      wholeChanges.add(index);
    } else {
      for (const line of selection) modifiedLines.add(line);
    }
  }
  return {
    text: buildPartialText(originalText, modifiedText, changes, { wholeChanges, modifiedLines }),
    summary: summarizeCommitSelection(changes, selections),
  };
}
