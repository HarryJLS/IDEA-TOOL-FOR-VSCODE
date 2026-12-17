import type { MonacoTokenRule } from './theme/monacoTheme';

/** 行范围使用 0-based、右端不包含；空范围准确表示新增或删除的锚点。 */
export interface DiffChange {
  originalStart: number;
  originalEnd: number;
  modifiedStart: number;
  modifiedEnd: number;
}

export interface DiffEditorSettings {
  fontFamily: string;
  fontSize: number;
  fontWeight: string;
  lineHeight: number;
  fontLigatures: boolean | string;
  tabSize: number;
  insertSpaces: boolean;
  renderWhitespace: 'none' | 'boundary' | 'selection' | 'trailing' | 'all';
}

export interface IdeaDiffData {
  type: 'content';
  id: number;
  key: string;
  original: string;
  modified: string;
  language: string;
  filePath: string;
  leftLabel: string;
  rightLabel: string;
  index: number;
  total: number;
  /** 只用于此次打开；刷新及恢复页面不重复执行边界定位。 */
  edge?: 'first' | 'last';
  settings: DiffEditorSettings;
}

export type IdeaDiffToWebview = IdeaDiffData
  | { type: 'loading'; id: number; filePath: string }
  | { type: 'settings'; settings: DiffEditorSettings }
  | { type: 'navigate'; id: number; delta: -1 | 1 }
  | { type: 'reveal'; id: number; edge: 'first' | 'last' }
  | { type: 'notice'; id: number; message: string }
  /** 当前 VS Code 主题的语法配色，页面据此定义 Monaco 主题；不带 id，与具体请求无关。 */
  | { type: 'theme'; rules: MonacoTokenRule[] };

export type IdeaDiffFromWebview = { type: 'ready' }
  | { type: 'adjacent'; id: number; delta: -1 | 1 }
  | { type: 'native'; id: number }
  | { type: 'source'; id: number; side: 'original' | 'modified'; line: number }
  | { type: 'error'; id: number; message: string }
  | { type: 'position'; id: number; selected: number }
  | { type: 'rendered'; id: number; changes: number; selected: number };

export interface DiffWorkerRequest {
  id: number;
  original: string;
  modified: string;
  ignoreWhitespace: boolean;
}

export interface DiffWorkerResult {
  id: number;
  changes: DiffChange[];
  error?: string;
}
