import type { DiffChange } from '../diffTypes';
import { splitLines } from '../git/diffHunks';

/**
 * 计算每一行在文本中的起始偏移；与 splitLines 保持一致（空文本视为 0 行）。
 * 仅用于把 0-based 行区间换算为字符偏移，保留原文其余部分的换行风格不变。
 */
function lineStarts(text: string, lines: readonly string[]): number[] {
  const starts: number[] = [];
  let offset = 0;
  for (let index = 0; index < lines.length; index++) {
    starts.push(offset);
    offset += lines[index].length;
    if (index < lines.length - 1) {
      if (text.startsWith('\r\n', offset)) offset += 2;
      else if (text[offset] === '\n') offset += 1;
    }
  }
  return starts;
}

/**
 * 参考 IDEA Diff 的「用左侧覆盖右侧」：把单个变更块在右侧（工作区 / 修改后文本）中的内容
 * 替换为左侧（历史 / 原始版本）对应代码块的内容，其余内容与换行风格保持不变。
 *
 * - 修改块：用左侧行替换右侧块；
 * - 右侧新增块（左侧为空）：删除右侧对应行；
 * - 右侧缺失块（左侧有删除行）：在锚点处补回左侧行。
 */
export function applyChangeFromOriginal(
  originalText: string,
  modifiedText: string,
  change: DiffChange,
): string {
  const original = splitLines(originalText);
  const modified = splitLines(modifiedText);
  const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
  const originalStart = clamp(change.originalStart, 0, original.length);
  const originalEnd = clamp(change.originalEnd, originalStart, original.length);
  const modifiedStart = clamp(change.modifiedStart, 0, modified.length);
  const modifiedEnd = clamp(change.modifiedEnd, modifiedStart, modified.length);
  const hasOriginal = originalEnd > originalStart;
  const hasModified = modifiedEnd > modifiedStart;
  if (!hasOriginal && !hasModified) return modifiedText;

  const eol = /\r\n/.test(modifiedText) || (!modifiedText && /\r\n/.test(originalText)) ? '\r\n' : '\n';
  const replacement = original.slice(originalStart, originalEnd).join(eol);
  const starts = lineStarts(modifiedText, modified);
  const startOffset = modifiedStart < modified.length ? starts[modifiedStart] : modifiedText.length;
  const endOffset = modifiedEnd < modified.length ? starts[modifiedEnd] : modifiedText.length;

  if (!hasOriginal) {
    // 左侧为空：删除右侧块；删除到文件末尾时连同块前的换行一起移除，避免留下多余空行
    let start = startOffset;
    if (modifiedEnd >= modified.length && modifiedStart > 0) {
      if (start >= 2 && modifiedText.slice(start - 2, start) === '\r\n') start -= 2;
      else if (start >= 1 && modifiedText[start - 1] === '\n') start -= 1;
    }
    return modifiedText.slice(0, start) + modifiedText.slice(endOffset);
  }

  if (!hasModified) {
    // 右侧为空：在锚点处补回左侧行
    const atEnd = modifiedStart >= modified.length;
    const prefixBreak = atEnd && modifiedText.length > 0 ? eol : '';
    const suffixBreak = atEnd ? '' : eol;
    return modifiedText.slice(0, startOffset) + prefixBreak + replacement + suffixBreak + modifiedText.slice(startOffset);
  }

  // 右侧已有行：整块替换为左侧行，保留块后换行
  const trailingBreak = modifiedEnd < modified.length ? eol : '';
  return modifiedText.slice(0, startOffset) + replacement + trailingBreak + modifiedText.slice(endOffset);
}
