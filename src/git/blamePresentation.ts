import type { BlameLine } from './blame';

export interface BlameDateColor {
  dark: string;
  light: string;
}

/** 同一天使用同一颜色；按当前文件中的日期排序，最新一天始终最绿。 */
export function blameDateColors(lines: BlameLine[]): Map<string, BlameDateColor> {
  const dateSet = new Set<string>();
  for (const line of lines) {
    if (!line.uncommitted && line.date) dateSet.add(line.date);
  }
  const dates = [...dateSet].sort();
  return new Map(dates.map((date, index) => {
    const recency = dates.length <= 1 ? 1 : index / (dates.length - 1);
    return [date, {
      dark: blend([67, 62, 77], [49, 103, 39], recency),
      light: blend([232, 225, 238], [180, 221, 154], recency),
    }];
  }));
}

function blend(from: number[], to: number[], amount: number): string {
  return `rgb(${from.map((value, index) => Math.round(value + (to[index] - value) * amount)).join(', ')})`;
}

export function blameLabel(line: BlameLine): string {
  if (line.uncommitted) return '尚未提交';
  const [year, month, day] = line.date.split('-');
  const date = year && month && day ? `${year}/${Number(month)}/${Number(day)}` : line.date;
  let name = '';
  let width = 0;
  for (const character of line.author) {
    // 中文及全角字符按两个等宽字符计，保持色块宽度一致。
    width += character.codePointAt(0)! >= 0x2e80 ? 2 : 1;
    if (width > 16) { name += '…'; break; }
    name += character;
  }
  return `${date.padEnd(10)} ${name}`;
}

/** 使用与姓名截断一致的字符宽度，整份文件共用列宽，滚动时不会跳动。 */
export function blameColumnWidth(lines: BlameLine[]): number {
  let maxWidth = 1;
  const seen = new Set<string>();
  for (const line of lines) {
    const key = line.uncommitted ? '\0' : `${line.date}\0${line.author}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let width = 0;
    for (const character of blameLabel(line)) {
      width += character.codePointAt(0)! >= 0x2e80 ? 2 : 1;
    }
    if (width > maxWidth) maxWidth = width;
  }
  return maxWidth;
}
