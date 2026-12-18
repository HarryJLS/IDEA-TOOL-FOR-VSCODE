/**
 * 纯 TypeScript 行级 Diff 变更块（Hunk）计算与导航定位。
 *
 * 用于复刻 IntelliJ IDEA Diff Viewer 的「上一个修改 / 下一个修改」行为：
 * - 文件内按变更块逐个跳转；
 * - 位于第一个变更块时点「上一个修改」，返回 -1 交由上层切换到上一个文件的最后一个修改；
 * - 位于最后一个变更块时点「下一个修改」，返回 -1 交由上层切换到下一个文件的第一个修改。
 */

import type { DiffChange, DiffInlineChange, DiffInlineSpan } from '../diffTypes';

export interface DiffHunk {
  /** 左侧（原始文件）0-based 起始行（含） */
  originalStart: number;
  /** 左侧（原始文件）0-based 结束行（含） */
  originalEnd: number;
  /** 右侧（修改后文件）0-based 起始行（含） */
  modifiedStart: number;
  /** 右侧（修改后文件）0-based 结束行（含） */
  modifiedEnd: number;
}

type EditOp = 'equal' | 'delete' | 'insert';

/** Myers 编辑距离上限：超大/极度分散的文件自动降级为单块，避免卡顿 */
const MAX_MYERS_D = 1500;
/** 行内词级差异的块规模与编辑距离上限，兼顾精细度与大块性能 */
const MAX_INLINE_HUNK_LINES = 40;
const MAX_INLINE_TOKENS = 600;
const MAX_INLINE_MYERS_D = 120;
const INLINE_TOKEN_RE = /[A-Za-z0-9_]+|[一-鿿぀-ヿ가-힯]+|[ \t]+|./g;

/** 将文本拆分为行数组；空串视为 0 行（新增/删除整文件时关键） */
export function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  return text.split(/\r?\n/);
}

/** 保留空范围的 Diff，供独立双栏视图绘制连接带和映射滚动位置。 */
export function computeDiffChanges(leftText: string, rightText: string): DiffChange[] {
  const left = splitLines(leftText);
  const right = splitLines(rightText);
  let prefix = 0;
  while (prefix < Math.min(left.length, right.length) && left[prefix] === right[prefix]) prefix++;
  let suffix = 0;
  while (suffix < Math.min(left.length, right.length) - prefix
    && left[left.length - 1 - suffix] === right[right.length - 1 - suffix]) suffix++;
  const a = left.slice(prefix, left.length - suffix);
  const b = right.slice(prefix, right.length - suffix);
  if (!a.length && !b.length) return [];
  if (!a.length || !b.length) {
    return [{ originalStart: prefix, originalEnd: prefix + a.length,
      modifiedStart: prefix, modifiedEnd: prefix + b.length }];
  }
  const ops = myersDiff(a, b);
  if (!ops) {
    return [{ originalStart: prefix, originalEnd: prefix + a.length,
      modifiedStart: prefix, modifiedEnd: prefix + b.length }];
  }
  const changes: DiffChange[] = [];
  let original = prefix;
  let modified = prefix;
  let current: DiffChange | undefined;
  for (const op of ops) {
    if (op === 'equal') {
      if (current) changes.push(current);
      current = undefined;
      original++;
      modified++;
      continue;
    }
    current ??= { originalStart: original, originalEnd: original,
      modifiedStart: modified, modifiedEnd: modified };
    if (op === 'delete') current.originalEnd = ++original;
    else current.modifiedEnd = ++modified;
  }
  if (current) changes.push(current);
  return changes;
}

interface InlineToken {
  text: string;
  line: number;
  startColumn: number;
  endColumn: number;
  newline: boolean;
}

function tokenizeHunk(lines: readonly string[], start: number, end: number, ignoreWhitespace: boolean): InlineToken[] {
  const tokens: InlineToken[] = [];
  for (let line = start; line < end; line++) {
    if (line > start) {
      tokens.push({ text: '\n', line, startColumn: 0, endColumn: 0, newline: true });
    }
    const content = lines[line] ?? '';
    INLINE_TOKEN_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = INLINE_TOKEN_RE.exec(content)) !== null) {
      const text = match[0];
      if (ignoreWhitespace && /^[ \t]+$/.test(text)) continue;
      tokens.push({
        text,
        line,
        startColumn: match.index,
        endColumn: match.index + text.length,
        newline: false,
      });
    }
  }
  return tokens;
}

function pushMergedSpan(spans: DiffInlineSpan[], token: InlineToken, lines: readonly string[]): void {
  if (token.newline || token.endColumn <= token.startColumn) return;
  const prev = spans[spans.length - 1];
  if (prev && prev.line === token.line) {
    if (prev.endColumn === token.startColumn) {
      prev.endColumn = token.endColumn;
      return;
    }
    // 同一行内两个变更词段之间若仅隔纯空白，合并为一段连续高亮，视觉更整洁（贴近 IDEA 词级高亮）
    const gap = (lines[token.line] ?? '').slice(prev.endColumn, token.startColumn);
    if (gap.length > 0 && /^[ \t]+$/.test(gap)) {
      prev.endColumn = token.endColumn;
      return;
    }
  }
  spans.push({ line: token.line, startColumn: token.startColumn, endColumn: token.endColumn });
}

/** 计算修改块（changed）内的词级精细差异，供 IDEA 风格行内高亮使用。 */
export function computeInlineDiffs(
  leftText: string,
  rightText: string,
  changes: readonly DiffChange[],
  ignoreWhitespace = false,
): DiffInlineChange[] {
  if (!changes.length) return [];
  const leftLines = splitLines(leftText);
  const rightLines = splitLines(rightText);
  const result: DiffInlineChange[] = [];

  for (let changeIndex = 0; changeIndex < changes.length; changeIndex++) {
    const change = changes[changeIndex];
    const origCount = change.originalEnd - change.originalStart;
    const modCount = change.modifiedEnd - change.modifiedStart;
    if (origCount <= 0 || modCount <= 0) continue;
    if (origCount > MAX_INLINE_HUNK_LINES || modCount > MAX_INLINE_HUNK_LINES) continue;

    const leftTokens = tokenizeHunk(leftLines, change.originalStart, change.originalEnd, ignoreWhitespace);
    const rightTokens = tokenizeHunk(rightLines, change.modifiedStart, change.modifiedEnd, ignoreWhitespace);
    if (!leftTokens.length || !rightTokens.length) continue;
    if (leftTokens.length > MAX_INLINE_TOKENS || rightTokens.length > MAX_INLINE_TOKENS) continue;

    const ops = myersDiff(
      leftTokens.map(token => token.text),
      rightTokens.map(token => token.text),
      MAX_INLINE_MYERS_D,
    );
    if (!ops) continue;

    const original: DiffInlineSpan[] = [];
    const modified: DiffInlineSpan[] = [];
    let li = 0;
    let ri = 0;
    for (const op of ops) {
      if (op === 'equal') {
        li++;
        ri++;
      } else if (op === 'delete') {
        pushMergedSpan(original, leftTokens[li++], leftLines);
      } else {
        pushMergedSpan(modified, rightTokens[ri++], rightLines);
      }
    }
    if (original.length || modified.length) {
      result.push({ changeIndex, original, modified });
    }
  }
  return result;
}

/** 计算左右文本之间的所有行级变更块（按行号升序排列、互不重叠） */
export function computeDiffHunks(leftText: string, rightText: string): DiffHunk[] {
  const left = splitLines(leftText);
  const right = splitLines(rightText);

  if (left.length === 0 && right.length === 0) return [];
  if (left.length === 0) {
    return [{ originalStart: 0, originalEnd: 0, modifiedStart: 0, modifiedEnd: right.length - 1 }];
  }
  if (right.length === 0) {
    return [{ originalStart: 0, originalEnd: left.length - 1, modifiedStart: 0, modifiedEnd: 0 }];
  }

  // 先裁剪公共前后缀，绝大多数代码修改可把 Myers 输入缩小到局部几十行
  let prefix = 0;
  const minLen = Math.min(left.length, right.length);
  while (prefix < minLen && left[prefix] === right[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    left[left.length - 1 - suffix] === right[right.length - 1 - suffix]
  ) {
    suffix++;
  }

  const leftMid = left.slice(prefix, left.length - suffix);
  const rightMid = right.slice(prefix, right.length - suffix);

  if (leftMid.length === 0 && rightMid.length === 0) return [];

  if (leftMid.length === 0) {
    const anchor = clampLine(prefix, left.length);
    return [
      {
        originalStart: anchor,
        originalEnd: anchor,
        modifiedStart: prefix,
        modifiedEnd: prefix + rightMid.length - 1,
      },
    ];
  }

  if (rightMid.length === 0) {
    const anchor = clampLine(prefix, right.length);
    return [
      {
        originalStart: prefix,
        originalEnd: prefix + leftMid.length - 1,
        modifiedStart: anchor,
        modifiedEnd: anchor,
      },
    ];
  }

  const ops = myersDiff(leftMid, rightMid);
  if (!ops) {
    // 超过编辑距离上限：降级为整个差异区间一个 hunk
    return [
      {
        originalStart: prefix,
        originalEnd: prefix + leftMid.length - 1,
        modifiedStart: prefix,
        modifiedEnd: prefix + rightMid.length - 1,
      },
    ];
  }

  return opsToHunks(ops, prefix, left.length, right.length);
}

/**
 * 在当前文件的 hunks 中查找下一个（delta > 0）或上一个（delta < 0）目标 hunk 下标。
 * 返回 -1 表示已到达文件边界，上层应切换到相邻文件。
 */
export function findTargetHunkIndex(
  hunks: readonly DiffHunk[],
  currentLine: number,
  delta: -1 | 1,
  side: 'original' | 'modified' = 'modified',
): number {
  if (hunks.length === 0) return -1;

  if (delta > 0) {
    for (let i = 0; i < hunks.length; i++) {
      const start = side === 'original' ? hunks[i].originalStart : hunks[i].modifiedStart;
      if (start > currentLine) return i;
    }
    return -1;
  }

  for (let i = hunks.length - 1; i >= 0; i--) {
    const end = side === 'original' ? hunks[i].originalEnd : hunks[i].modifiedEnd;
    if (end < currentLine) return i;
  }
  return -1;
}

/** 将字符串行驻留为整型 ID，让 Myers 内层比较从字符串比较降为寄存器整数比较 */
function internLines(a: string[], b: string[]): { aIds: Int32Array; bIds: Int32Array } {
  const dict = new Map<string, number>();
  let nextId = 1;
  const aIds = new Int32Array(a.length);
  for (let i = 0; i < a.length; i++) {
    const line = a[i];
    let id = dict.get(line);
    if (id === undefined) { id = nextId++; dict.set(line, id); }
    aIds[i] = id;
  }
  const bIds = new Int32Array(b.length);
  for (let i = 0; i < b.length; i++) {
    const line = b[i];
    let id = dict.get(line);
    if (id === undefined) { id = nextId++; dict.set(line, id); }
    bIds[i] = id;
  }
  return { aIds, bIds };
}

/** Myers O(ND) 最短编辑脚本算法；超出上限返回 null 供上层降级 */
function myersDiff(a: string[], b: string[], limit = MAX_MYERS_D): EditOp[] | null {
  const n = a.length;
  const m = b.length;
  const { aIds, bIds } = internLines(a, b);
  const maxD = Math.min(n + m, limit);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  // trace[d] 只保存第 d 步回溯实际需要的 [- (d - 1), d - 1] 区间，避免每步整段拷贝 v
  const trace: Int32Array[] = [];

  for (let d = 0; d <= maxD; d++) {
    trace.push(d === 0 ? new Int32Array(0) : v.slice(offset - (d - 1), offset + d));
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[k - 1 + offset] < v[k + 1 + offset])) {
        x = v[k + 1 + offset];
      } else {
        x = v[k - 1 + offset] + 1;
      }
      let y = x - k;
      while (x < n && y < m && aIds[x] === bIds[y]) {
        x++;
        y++;
      }
      v[k + offset] = x;
      if (x >= n && y >= m) {
        return backtrack(trace, n, m);
      }
    }
  }

  return null;
}

function backtrack(trace: Int32Array[], n: number, m: number): EditOp[] {
  const ops: EditOp[] = [];
  let x = n;
  let y = m;

  for (let d = trace.length - 1; d > 0; d--) {
    const prev = trace[d];
    const localOffset = d - 1;
    const k = x - y;
    const prevK =
      k === -d || (k !== d && prev[k - 1 + localOffset] < prev[k + 1 + localOffset]) ? k + 1 : k - 1;
    const prevX = prev[prevK + localOffset];
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      ops.push('equal');
      x--;
      y--;
    }

    if (x === prevX) {
      ops.push('insert');
    } else {
      ops.push('delete');
    }
    x = prevX;
    y = prevY;
  }

  while (x > 0 && y > 0) {
    ops.push('equal');
    x--;
    y--;
  }

  ops.reverse();
  return ops;
}

function opsToHunks(
  ops: EditOp[],
  prefix: number,
  leftTotal: number,
  rightTotal: number,
): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let origLine = prefix;
  let modLine = prefix;

  let inHunk = false;
  let origStart = 0;
  let origCount = 0;
  let modStart = 0;
  let modCount = 0;

  const flush = (): void => {
    if (!inHunk) return;
    const oStart = clampLine(origStart, leftTotal);
    const oEnd = origCount > 0 ? clampLine(origStart + origCount - 1, leftTotal) : oStart;
    const mStart = clampLine(modStart, rightTotal);
    const mEnd = modCount > 0 ? clampLine(modStart + modCount - 1, rightTotal) : mStart;
    hunks.push({
      originalStart: oStart,
      originalEnd: oEnd,
      modifiedStart: mStart,
      modifiedEnd: mEnd,
    });
    inHunk = false;
    origCount = 0;
    modCount = 0;
  };

  for (const op of ops) {
    if (op === 'equal') {
      flush();
      origLine++;
      modLine++;
    } else {
      if (!inHunk) {
        inHunk = true;
        origStart = origLine;
        modStart = modLine;
      }
      if (op === 'delete') {
        origLine++;
        origCount++;
      } else {
        modLine++;
        modCount++;
      }
    }
  }
  flush();

  return hunks;
}

function clampLine(line: number, totalLines: number): number {
  if (totalLines <= 0) return 0;
  return Math.max(0, Math.min(totalLines - 1, line));
}
