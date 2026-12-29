import type { DiffChange } from '../diffTypes';
import { splitLines } from '../git/diffHunks';

/** 用户在 IDEA Diff 中选择要提交的部分：整块变更或右侧（修改后）的若干行。 */
export interface PartialSelection {
  /** 整块提交的变更下标（对应 changes 数组） */
  wholeChanges?: ReadonlySet<number>;
  /** 按行提交时，右侧（modified）0-based 行号集合 */
  modifiedLines?: ReadonlySet<number>;
}

/**
 * 基于原始版本构造「仅包含所选更改」的完整文件文本，交给 git 写入对象库并提交。
 *
 * - 整块选择：直接用修改后文本中的对应行替换原始行区间（含纯删除块）；
 * - 按行选择：在一个变更块内把原始行与修改后行按相对位置配对，只替换/新增/删除被选中的行，
 *   未选中的原始行保留、未选中的修改后新增行丢弃；
 * - 保留原始文件的换行符风格（CRLF / LF）与末尾换行。
 */
export function buildPartialText(
  originalText: string,
  modifiedText: string,
  changes: readonly DiffChange[],
  selection: PartialSelection,
): string {
  const original = splitLines(originalText);
  const modified = splitLines(modifiedText);
  const eol =
    (/\r\n/.test(originalText) || (!originalText && /\r\n/.test(modifiedText))) ? '\r\n' : '\n';
  const wholeChanges = selection.wholeChanges;
  const modifiedLines = selection.modifiedLines;
  const out: string[] = [];
  let cursor = 0;

  for (let index = 0; index < changes.length; index++) {
    const change = changes[index];
    if (change.originalStart > cursor) {
      out.push(...original.slice(cursor, change.originalStart));
    }
    if (wholeChanges?.has(index)) {
      out.push(...modified.slice(change.modifiedStart, change.modifiedEnd));
    } else {
      const originalLength = change.originalEnd - change.originalStart;
      const modifiedLength = change.modifiedEnd - change.modifiedStart;
      const max = Math.max(originalLength, modifiedLength);
      for (let offset = 0; offset < max; offset++) {
        const hasOriginal = offset < originalLength;
        const hasModified = offset < modifiedLength;
        const modifiedLineIndex = change.modifiedStart + offset;
        const selected = hasModified && (modifiedLines?.has(modifiedLineIndex) ?? false);
        if (selected) {
          out.push(modified[modifiedLineIndex]);
        } else if (hasOriginal) {
          out.push(original[change.originalStart + offset]);
        }
      }
    }
    cursor = Math.max(cursor, change.originalEnd);
  }

  if (cursor < original.length) {
    out.push(...original.slice(cursor));
  }
  return out.join(eol);
}
