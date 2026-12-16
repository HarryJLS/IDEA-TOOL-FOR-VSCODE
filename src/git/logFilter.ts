import type { FilterScope, LogFilter } from '../types';

/**
 * 提交检索条件的规整与比较。
 *
 * 扩展端与 Webview 前端共用这一份实现：前端据此判断「输入框里的条件是否就是当前列表的条件」，
 * 扩展端据此判断「是否需要重新扫描历史」，两边口径必须一致，否则会出现列表与检索框对不上的情况。
 */

/** 把用户输入规整成检索条件：去掉首尾空白；空串表示不检索，未知的范围退回提交信息 */
export function normalizeFilter(query: string, scope: string): LogFilter | null {
  const trimmed = query.trim();
  if (!trimmed) return null;
  return { query: trimmed, scope: scope === 'author' ? 'author' : 'message' };
}

/** 两个检索条件是否等价；null 与缺失字段（undefined）都表示不检索 */
export function sameFilter(a: LogFilter | null | undefined, b: LogFilter | null | undefined): boolean {
  // 用真值判断而不是 === null：消息里漏带字段时得到的是 undefined，不能让它落到下面的属性比较而抛错
  if (!a || !b) return !a && !b;
  return a.scope === b.scope && a.query === b.query;
}

/**
 * 只折叠 ASCII 字母的大小写，长度不变。
 *
 * 扩展端固定以 LC_ALL=C 拉起 git，git 的 -i 在该 locale 下只折叠 ASCII 字母；
 * 前端高亮与扩展端的命中位置判断都走这里，两边口径才一致。
 */
export function foldAscii(text: string): string {
  return text.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
}

/** text 是否包含 query（ASCII 字母大小写不敏感），用于判断命中位置是否落在展示字段上 */
export function containsFolded(text: string, query: string): boolean {
  return foldAscii(text).includes(foldAscii(query));
}

/** 检索范围的取值是否受支持；用于把外部传入的字符串收敛成 FilterScope */
export function isFilterScope(value: unknown): value is FilterScope {
  return value === 'message' || value === 'author';
}
