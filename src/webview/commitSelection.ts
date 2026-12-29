import type { DiffChange } from '../diffTypes';
import type {
  CommitCheckState,
  CommitSelectionSummary,
  SerializedChangeSelection,
} from '../types';
import { buildPartialText } from './partialCommit';

/**
 * 单个变更块的提交选择（与 IDEA 对比页的勾选语义一致）：
 * - `null`：整块包含在提交中（默认）；
 * - `Set`：只包含集合中的修改后行号；空集合表示整块排除。
 */
export type ChangeSelection = ReadonlySet<number> | null;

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

/** 把内存中的勾选状态转换为可跨 postMessage / 持久化传输的纯数据。 */
export function serializeCommitSelections(selections: readonly ChangeSelection[]): SerializedChangeSelection[] {
  return selections.map((selection) => selection === null ? null : Array.from(selection).sort((a, b) => a - b));
}

/** 根据文件级勾选状态（以及部分勾选的序列化数据）还原每个变更块的勾选。 */
export function selectionsFromCommitState(
  changes: readonly DiffChange[],
  state: CommitCheckState,
  serialized?: readonly SerializedChangeSelection[] | null,
): ChangeSelection[] {
  if (state === 'checked') return changes.map(() => null);
  if (state === 'unchecked') return changes.map(() => new Set<number>());
  if (!Array.isArray(serialized) || serialized.length !== changes.length) return changes.map(() => null);
  return changes.map((change, index) => {
    const entry = serialized[index];
    if (entry === null) return null;
    if (!Array.isArray(entry)) return new Set<number>();
    const selected = new Set<number>();
    for (const line of entry) {
      if (Number.isInteger(line) && line >= change.modifiedStart && line < change.modifiedEnd) selected.add(line);
    }
    return selected;
  });
}

/** 由变更块勾选推导文件级状态：整文件包含 / 部分包含 / 整文件排除。 */
export function commitStateFromSelections(
  changes: readonly DiffChange[],
  selections: readonly ChangeSelection[],
): CommitCheckState {
  if (changes.length === 0) return 'unchecked';
  let included = 0;
  let whole = 0;
  for (let index = 0; index < changes.length; index++) {
    const selection = selections[index] ?? null;
    if (selection === null) {
      included++;
      whole++;
    } else if (selection.size > 0) {
      included++;
    }
  }
  if (included === 0) return 'unchecked';
  if (whole === changes.length) return 'checked';
  return 'partial';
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
