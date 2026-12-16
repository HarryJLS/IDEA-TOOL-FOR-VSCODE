/** Webview 前端共享的纯 DOM / 字符串工具函数 */

import { foldAscii } from '../git/logFilter';

export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

export function escAttr(s: string): string {
  return esc(s);
}

/**
 * 把文本中命中检索词的片段包成 <mark>，其余部分照常转义；检索词为空时等价于 esc。
 * 命中判定只折叠 ASCII 字母的大小写，与扩展端 git 检索的口径一致（见 foldAscii）。
 */
export function highlight(text: string, query: string): string {
  if (!query) return esc(text);

  // foldAscii 不改变长度，折叠后的下标可以直接用在原文上
  const hay = foldAscii(text);
  const needle = foldAscii(query);

  let out = '';
  let pos = 0;
  for (;;) {
    const idx = hay.indexOf(needle, pos);
    if (idx < 0) break;
    out += esc(text.slice(pos, idx)) + `<mark class="hit">${esc(text.slice(idx, idx + needle.length))}</mark>`;
    pos = idx + needle.length;
  }
  return out + esc(text.slice(pos));
}

/** 剪贴板写入：Webview 里 clipboard API 可能被拒，失败时退回 execCommand */
export function copyText(text: string): void {
  if (navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).catch(() => legacyCopy(text));
    return;
  }
  legacyCopy(text);
}

function legacyCopy(text: string): void {
  const area = document.createElement('textarea');
  area.value = text;
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  document.execCommand('copy');
  area.remove();
}

export function must<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`缺少 DOM 节点: #${id}`);
  return el as T;
}
