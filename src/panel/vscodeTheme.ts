import * as vscode from 'vscode';
import { mergeThemeFile, monacoTokenRules, parseThemeFile, type MonacoTokenRule, type RawThemeFile } from '../theme/monacoTheme';

/** 主题扩展在 package.json 中贡献的条目。 */
interface ThemeContribution {
  id?: string;
  label?: string;
  path?: string;
}

/** include 链保护：主题互相引用时避免无限递归。 */
const MAX_INCLUDE_DEPTH = 8;

const cache = new Map<string, MonacoTokenRule[]>();

/**
 * 读取当前 VS Code 主题的语法配色，转换成 Monaco 规则。
 * 任何一步失败都返回空数组，Webview 侧回退到 Monaco 内置主题，不影响 Diff 展示。
 */
export async function loadMonacoTokenRules(): Promise<MonacoTokenRule[]> {
  const name = vscode.workspace.getConfiguration('workbench').get<string>('colorTheme', '');
  if (!name) return [];
  const cached = cache.get(name);
  if (cached) return cached;
  const rules = await readThemeRules(name).catch(() => []);
  cache.set(name, rules);
  return rules;
}

/** 主题切换后清空缓存，保证下次读取拿到新主题。 */
export function clearMonacoTokenRulesCache(): void {
  cache.clear();
}

async function readThemeRules(name: string): Promise<MonacoTokenRule[]> {
  const theme = findTheme(name);
  if (!theme) return [];
  const file = await readThemeFile(theme, 0);
  return file ? monacoTokenRules(file.tokenColors ?? []) : [];
}

/** 按 `workbench.colorTheme` 的取值定位主题文件：优先匹配贡献的 id，其次 label。 */
function findTheme(name: string): vscode.Uri | undefined {
  const wanted = name.toLowerCase();
  let byLabel: vscode.Uri | undefined;
  for (const extension of vscode.extensions.all) {
    const themes: unknown = extension.packageJSON?.contributes?.themes;
    if (!Array.isArray(themes)) continue;
    for (const theme of themes as ThemeContribution[]) {
      if (!theme?.path) continue;
      const uri = vscode.Uri.joinPath(extension.extensionUri, theme.path);
      if (theme.id === name) return uri;
      if (!byLabel && (theme.label ?? '').toLowerCase() === wanted) byLabel = uri;
    }
  }
  return byLabel;
}

/** 读取主题文件并沿 include 链合并：被包含的主题作为底色，当前文件覆盖其规则。 */
async function readThemeFile(uri: vscode.Uri, depth: number): Promise<RawThemeFile | undefined> {
  if (depth > MAX_INCLUDE_DEPTH) return undefined;
  const bytes = await vscode.workspace.fs.readFile(uri);
  const parsed = parseThemeFile(new TextDecoder().decode(bytes));
  if (!parsed?.include) return parsed;
  const base = await readThemeFile(vscode.Uri.joinPath(vscode.Uri.joinPath(uri, '..'), parsed.include), depth + 1);
  return base ? mergeThemeFile(base, parsed) : parsed;
}
