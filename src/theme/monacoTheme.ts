/**
 * 把 VS Code 主题的 TextMate 规则映射成 Monaco 主题规则。
 *
 * Monaco 在 Webview 中独立运行，不认识 VS Code 的主题文件，只认自己的 token 名
 * （如 `keyword`、`type.identifier`）；VS Code 主题用的是 TextMate scope（如
 * `entity.name.type`）。这里做两件事：把主题文件（JSONC）解析出来，再按
 * 「Monaco token → TextMate scope 候选」查表生成 Monaco 规则。
 *
 * 全部为纯函数，不依赖 vscode API，便于单测直接加载。
 */

/** VS Code 主题文件里的单条 TextMate 规则。 */
export interface ThemeTokenSettings {
  foreground?: string;
  background?: string;
  fontStyle?: string;
}
export interface ThemeTokenRule {
  scope?: string | string[];
  settings?: ThemeTokenSettings;
}

/** VS Code 主题文件结构（只取用到的字段）。 */
export interface RawThemeFile {
  /** 相对当前文件的被包含主题，作为底色；当前文件覆盖其规则。 */
  include?: string;
  colors?: Record<string, string>;
  tokenColors?: ThemeTokenRule[];
}

/** Monaco 主题规则：颜色为不带 # 的十六进制。 */
export interface MonacoTokenRule {
  token: string;
  foreground?: string;
  fontStyle?: string;
}

/**
 * Monaco token → TextMate scope 候选，按优先级从具体到宽泛。
 *
 * token 名取自 Monaco 各语言 Monarch tokenizer 的实际产出（typescript / java / go /
 * python / css / html / xml / sql / rust 等），以及内置主题着色过的派生 token。
 * Monaco 对 token 按点分段逐级回退（`attribute.value.number.css` → `attribute.value`），
 * 所以派生 token 不必穷举，只有需要区别于基础 token 时才单列。
 */
const SCOPES_BY_TOKEN: Record<string, string[]> = {
  // —— 基础 token ——
  comment: ['comment'],
  string: ['string', 'string.quoted'],
  number: ['constant.numeric', 'number'],
  keyword: ['keyword', 'storage', 'storage.type'],
  identifier: ['variable.other', 'variable'],
  type: ['entity.name.type', 'support.type', 'storage.type'],
  'type.identifier': ['entity.name.type', 'support.type', 'support.class'],
  delimiter: ['punctuation', 'punctuation.definition'],
  operator: ['keyword.operator', 'punctuation.accessor'],
  regexp: ['string.regexp', 'constant.character.escape'],
  tag: ['entity.name.tag', 'meta.tag'],
  'attribute.name': ['entity.other.attribute-name', 'meta.attribute'],
  'attribute.value': ['entity.other.attribute-value', 'string.quoted', 'string'],
  metatag: ['meta.tag', 'entity.name.tag', 'meta'],
  annotation: ['storage.type.annotation', 'entity.name.type.annotation', 'meta.annotation'],
  constant: ['constant', 'constant.language'],
  predefined: ['support.function', 'support.class', 'support.type', 'variable.language'],
  invalid: ['invalid.illegal', 'invalid'],
  key: ['variable.other.property', 'support.type.property-name', 'entity.name.tag.yaml'],
  value: ['string', 'constant'],
  variable: ['variable', 'variable.other'],
  'variable.predefined': ['support.variable', 'variable.language', 'variable'],
  'variable.parameter': ['variable.parameter', 'variable'],
  namespace: ['entity.name.namespace', 'support.other.namespace', 'entity.name.type.namespace'],
  function: ['entity.name.function', 'support.function', 'meta.function-call'],
  member: ['entity.name.function.member', 'entity.name.function', 'support.function'],
  macro: ['entity.name.function.preprocessor', 'meta.preprocessor', 'entity.name.function'],
  label: ['entity.name.label'],
  property: ['variable.other.property', 'support.variable.property'],
  emphasis: ['markup.italic', 'emphasis'],
  strong: ['markup.bold', 'strong'],
  meta: ['meta', 'meta.embedded'],

  // —— 派生 token：与基础 token 语义不同，需要单独着色 ——
  'comment.doc': ['comment.documentation', 'comment.block.documentation', 'comment'],
  'comment.quote': ['comment', 'string.quoted'],
  'string.escape': ['constant.character.escape', 'string.escape'],
  'string.escape.invalid': ['invalid.illegal', 'constant.character.escape'],
  'string.invalid': ['invalid.illegal', 'string'],
  'string.quote': ['punctuation.definition.string', 'string'],
  'string.delimiter': ['punctuation.definition.string', 'string'],
  'string.raw.begin': ['punctuation.definition.string', 'string'],
  'string.raw.end': ['punctuation.definition.string', 'string'],
  'string.heredoc.delimiter': ['punctuation.definition.string', 'string'],
  'string.key': ['support.type.property-name', 'variable.other.property', 'string'],
  'string.key.json': ['support.type.property-name.json', 'support.type.property-name', 'string'],
  'string.value': ['string'],
  'string.value.json': ['string.json', 'string'],
  'string.html': ['string.quoted', 'string'],
  'string.sql': ['string.quoted.sql', 'string'],
  'string.yaml': ['string.unquoted.yaml', 'string'],
  'number.hex': ['constant.numeric.hex', 'constant.numeric'],
  'number.float': ['constant.numeric.float', 'constant.numeric'],
  'number.binary': ['constant.numeric', 'number'],
  'number.octal': ['constant.numeric', 'number'],
  'keyword.control': ['keyword.control', 'keyword'],
  'keyword.flow': ['keyword.control', 'keyword'],
  'keyword.other': ['keyword.other', 'keyword'],
  'keyword.type': ['storage.type', 'keyword'],
  'keyword.json': ['constant.language.json', 'constant.language', 'keyword'],
  'keyword.php': ['keyword', 'storage.type.php'],
  'keyword.block': ['keyword.control', 'keyword'],
  'keyword.catch': ['keyword.control', 'keyword'],
  'keyword.choice': ['keyword.control', 'keyword'],
  'keyword.try': ['keyword.control', 'keyword'],
  'keyword.directive.include': ['keyword.control.directive', 'meta.preprocessor.include', 'keyword'],
  'identifier.quote': ['punctuation.definition.string', 'string'],
  'identifier.php': ['variable.other.php', 'variable'],
  'delimiter.bracket': ['punctuation', 'meta.brace'],
  'delimiter.curly': ['punctuation', 'meta.brace'],
  'delimiter.parenthesis': ['punctuation', 'meta.brace'],
  'delimiter.square': ['punctuation', 'meta.brace'],
  'delimiter.angle': ['punctuation.definition.tag', 'punctuation'],
  'delimiter.backtick': ['punctuation.definition.string', 'punctuation'],
  'delimiter.cdata': ['punctuation.definition.tag', 'punctuation'],
  'delimiter.html': ['punctuation.definition.tag', 'punctuation'],
  'delimiter.xml': ['punctuation.definition.tag', 'punctuation'],
  'regexp.escape': ['constant.character.escape', 'string.regexp'],
  'regexp.escape.control': ['constant.character.escape', 'string.regexp'],
  'regexp.delim': ['punctuation.definition.string', 'string.regexp'],
  'regexp.invalid': ['invalid.illegal', 'string.regexp'],
  'tag.html': ['entity.name.tag', 'meta.tag'],
  'tag.class.pug': ['entity.other.attribute-name.class', 'entity.name.tag'],
  'tag.id.pug': ['entity.other.attribute-name.id', 'entity.name.tag'],
  'attribute.value.number': ['constant.numeric', 'support.constant', 'string'],
  'attribute.value.number.css': ['constant.numeric.css', 'constant.numeric', 'string'],
  'attribute.value.unit': ['constant.numeric', 'keyword.other.unit', 'string'],
  'attribute.value.unit.css': ['keyword.other.unit.css', 'constant.numeric', 'string'],
  'attribute.value.hex': ['constant.other.color', 'constant.numeric', 'string'],
  'attribute.value.hex.css': ['constant.other.color.css', 'constant.numeric', 'string'],
  'attribute.value.html': ['string.quoted', 'string'],
  'attribute.value.xml': ['string.quoted', 'string'],
  'metatag.content.html': ['meta.tag', 'string'],
  'metatag.html': ['entity.name.tag', 'meta.tag'],
  'metatag.xml': ['entity.name.tag', 'meta.tag'],
  'metatag.php': ['meta.tag', 'keyword'],
  'constant.php': ['constant.language.php', 'constant.language', 'constant'],
  'variable.php': ['variable.other.php', 'variable'],
  'variable.predefined.php': ['variable.language.php', 'support.variable', 'variable'],
  'operator.sql': ['keyword.operator', 'keyword'],
  'operator.scss': ['keyword.operator', 'keyword'],
  'operator.swift': ['keyword.operator', 'keyword'],
  'predefined.sql': ['support.function.sql', 'support.function', 'keyword'],
  'meta.tag': ['meta.tag', 'entity.name.tag'],
  'meta.scss': ['meta', 'variable'],
  'keyword.table.middle': ['markup.table', 'keyword'],
  'keyword.table.right': ['markup.table', 'keyword'],
};

/** 需要着色的 Monaco token，顺序即输出顺序。 */
const MONACO_TOKENS = Object.keys(SCOPES_BY_TOKEN);

/** 把注释替换为空白，保留换行与长度，避免相邻 token 粘连。 */
function stripComments(text: string): string {
  let out = '';
  let index = 0;
  let inString = false;
  while (index < text.length) {
    const char = text[index];
    if (inString) {
      out += char;
      // 转义字符整体拷贝，避免把 \" 误判为字符串结束
      if (char === '\\') { out += text[index + 1] ?? ''; index += 2; continue; }
      if (char === '"') inString = false;
      index += 1;
      continue;
    }
    if (char === '"') { inString = true; out += char; index += 1; continue; }
    if (char === '/' && text[index + 1] === '/') {
      while (index < text.length && text[index] !== '\n') { out += ' '; index += 1; }
      continue;
    }
    if (char === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index + 2);
      const stop = end === -1 ? text.length : end + 2;
      while (index < stop) { out += text[index] === '\n' ? '\n' : ' '; index += 1; }
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

/** 去掉对象 / 数组结尾的逗号；字符串字面量内的内容原样保留。 */
function stripTrailingCommas(text: string): string {
  let out = '';
  let inString = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      out += char;
      if (char === '\\') { out += text[index + 1] ?? ''; index += 1; continue; }
      if (char === '"') inString = false;
      continue;
    }
    if (char === '"') { inString = true; out += char; continue; }
    if (char === ',') {
      // 向后看第一个非空白字符：紧跟 } 或 ] 说明是尾逗号
      let ahead = index + 1;
      while (ahead < text.length && /\s/.test(text[ahead])) ahead += 1;
      if (text[ahead] === '}' || text[ahead] === ']') continue;
    }
    out += char;
  }
  return out;
}

/** 解析主题文件（JSONC：允许注释与尾逗号）。失败返回 undefined，由调用方回退到内置主题。 */
export function parseThemeFile(text: string): RawThemeFile | undefined {
  try {
    const parsed: unknown = JSON.parse(stripTrailingCommas(stripComments(text)));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as RawThemeFile : undefined;
  } catch {
    return undefined;
  }
}

/** 合并被包含主题与当前主题：当前主题的规则在后（同 scope 后者生效），颜色以当前主题为准。 */
export function mergeThemeFile(base: RawThemeFile, override: RawThemeFile): RawThemeFile {
  return {
    colors: { ...base.colors, ...override.colors },
    tokenColors: [...(base.tokenColors ?? []), ...(override.tokenColors ?? [])],
  };
}

/** 把主题里的颜色规范成 Monaco 接受的十六进制（不带 #）。无法识别时返回 undefined。 */
export function normalizeColor(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const text = value.trim();
  const hex = /^#([\da-f]{3,8})$/i.exec(text);
  if (hex) {
    const digits = hex[1];
    if (digits.length === 3) return digits.split('').map(digit => digit + digit).join('').toUpperCase();
    return digits.length === 6 || digits.length === 8 ? digits.toUpperCase() : undefined;
  }
  const rgb = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/i.exec(text);
  if (!rgb) return undefined;
  const channel = (input: string) => Math.max(0, Math.min(255, Math.round(Number(input)))).toString(16).padStart(2, '0');
  const alpha = rgb[4] === undefined ? '' : channel(String(Number(rgb[4]) * 255));
  return `${channel(rgb[1])}${channel(rgb[2])}${channel(rgb[3])}${alpha}`.toUpperCase();
}

function normalizeFontStyle(value: string | undefined): string | undefined {
  const style = value?.trim().toLowerCase();
  return !style || style === 'normal' || style === 'none' ? undefined : style;
}

interface IndexedRule {
  selectors: string[];
  settings: ThemeTokenSettings;
  order: number;
}

/** 展开主题规则：scope 可能是字符串、逗号分隔的多个选择器或数组。 */
function indexRules(tokenColors: ThemeTokenRule[]): IndexedRule[] {
  const rules: IndexedRule[] = [];
  tokenColors.forEach((rule, order) => {
    if (!rule?.settings) return;
    const scopes = Array.isArray(rule.scope) ? rule.scope : typeof rule.scope === 'string' ? rule.scope.split(',') : [];
    const selectors = scopes.map(scope => scope.trim()).filter(Boolean);
    if (selectors.length) rules.push({ selectors, settings: rule.settings, order });
  });
  return rules;
}

function depth(scope: string): number {
  return scope.split('.').length;
}

/**
 * TextMate scope 选择器对目标 scope 的匹配得分，0 表示不匹配。
 *
 * TextMate 的匹配方向是「token scope 必须以选择器为前缀」：选择器 `keyword.control`
 * 匹配 `keyword.control.ts`，但不匹配宽泛的 `keyword`。所以查询基础 token `keyword`
 * 时，主题里更具体的 `keyword.control` 规则不应参与竞争。多个选择器同时命中时，
 * 更具体的选择器（段数更多）得分更高。
 */
function matchScore(selector: string, scope: string): number {
  const parts = selector.trim().split(/\s+/);
  const target = parts[parts.length - 1];
  // 排除选择器（`-comment`）只做减法，这里不参与正向匹配
  if (!target || target.startsWith('-')) return 0;
  // 后代选择器（`meta.class entity.name`）取最后一段并降权，避免盖过精确规则
  const penalty = parts.length > 1 ? 1 : 0;
  if (target === scope) return depth(target) * 1000 + 300 - penalty;
  if (scope.startsWith(`${target}.`)) return depth(target) * 1000 + 100 - penalty;
  return 0;
}

function bestMatch(rules: IndexedRule[], scope: string): ThemeTokenSettings | undefined {
  let best: { score: number; order: number; settings: ThemeTokenSettings } | undefined;
  for (const rule of rules) {
    for (const selector of rule.selectors) {
      const score = matchScore(selector, scope);
      if (score <= 0) continue;
      // 同分取后定义的规则，与 TextMate「后者覆盖前者」一致
      if (!best || score > best.score || (score === best.score && rule.order > best.order)) {
        best = { score, order: rule.order, settings: rule.settings };
      }
    }
  }
  return best?.settings;
}

/** 沿 token 的点分段前缀查找已生成的父级规则。 */
function parentRule(byToken: Map<string, MonacoTokenRule>, token: string): MonacoTokenRule | undefined {
  for (let index = token.lastIndexOf('.'); index > 0; index = token.lastIndexOf('.', index - 1)) {
    const parent = byToken.get(token.slice(0, index));
    if (parent) return parent;
  }
  return undefined;
}

/**
 * 由主题的 tokenColors 生成 Monaco 主题规则。
 * 每个 token 按候选 scope 顺序查找，命中第一个有前景色或字体样式的规则即采用。
 */
export function monacoTokenRules(tokenColors: ThemeTokenRule[]): MonacoTokenRule[] {
  const rules = indexRules(tokenColors);
  if (!rules.length) return [];
  const result: MonacoTokenRule[] = [];
  const byToken = new Map<string, MonacoTokenRule>();
  for (const token of MONACO_TOKENS) {
    for (const scope of SCOPES_BY_TOKEN[token]) {
      const settings = bestMatch(rules, scope);
      if (!settings) continue;
      const foreground = normalizeColor(settings.foreground);
      const fontStyle = normalizeFontStyle(settings.fontStyle);
      // 只带背景色的规则在 Monaco 中会整段染色，容易盖住差异高亮，忽略
      if (!foreground && !fontStyle) continue;
      const rule: MonacoTokenRule = { token, ...(foreground ? { foreground } : {}), ...(fontStyle ? { fontStyle } : {}) };
      byToken.set(token, rule);
      // 派生 token 与父级同色时省略：Monaco 对 token 按点分段逐级回退，父级规则已经生效
      const parent = parentRule(byToken, token);
      if (parent && parent.foreground === rule.foreground && parent.fontStyle === rule.fontStyle) break;
      result.push(rule);
      break;
    }
  }
  return result;
}
