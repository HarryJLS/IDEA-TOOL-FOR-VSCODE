import type { MonacoTokenRule } from './theme/monacoTheme';
import type { CommitCheckState, CommitSelectionScope, CommitSelectionSummary, DiffCommitSelectionState, SerializedChangeSelection } from './types';

export type { CommitCheckState, CommitSelectionScope, CommitSelectionSummary, DiffCommitSelectionState, SerializedChangeSelection };

/** 行范围使用 0-based、右端不包含；空范围准确表示新增或删除的锚点。 */
export interface DiffChange {
  originalStart: number;
  originalEnd: number;
  modifiedStart: number;
  modifiedEnd: number;
}

/** 单行内的词级/字符级变更范围（0-based 行号与列范围，右端不包含）。 */
export interface DiffInlineSpan {
  line: number;
  startColumn: number;
  endColumn: number;
}

/** 单个修改块（changed）左右两侧的行内精细差异片段。 */
export interface DiffInlineChange {
  changeIndex: number;
  original: DiffInlineSpan[];
  modified: DiffInlineSpan[];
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
  /** 仅从 Commit 工具窗口打开的工作区对比支持按代码块 / 行提交 */
  canCommit?: boolean;
  /** 打开对比页时该文件在 Commit 视图中的勾选状态（用于恢复按块 / 按行选择） */
  commitSelection?: DiffCommitSelectionState;
  settings: DiffEditorSettings;
}

export type IdeaDiffToWebview = IdeaDiffData
  | { type: 'loading'; id: number; filePath: string }
  | { type: 'settings'; settings: DiffEditorSettings }
  | { type: 'navigate'; id: number; delta: -1 | 1 }
  | { type: 'jumpToSource'; id: number }
  | { type: 'reveal'; id: number; edge: 'first' | 'last' }
  | { type: 'notice'; id: number; message: string }
  /** 所选更改已成功提交；页面随后关闭勾选控件，避免基于旧基线重复提交 */
  | { type: 'committed'; id: number }
  /** Commit 视图更改了该文件的整文件勾选状态，对比页同步全部包含 / 全部排除 */
  | { type: 'commitSelection'; id: number; state: CommitCheckState; selections?: SerializedChangeSelection[] }
  /** 当前 VS Code 主题的语法配色，页面据此定义 Monaco 主题；不带 id，与具体请求无关。 */
  | { type: 'theme'; rules: MonacoTokenRule[] };

export type IdeaDiffFromWebview = { type: 'ready' }
  | { type: 'adjacent'; id: number; delta: -1 | 1 }
  | { type: 'native'; id: number }
  | { type: 'source'; id: number; side: 'original' | 'modified'; line: number }
  | { type: 'error'; id: number; message: string }
  | { type: 'position'; id: number; selected: number }
  | {
      type: 'selectionChanged';
      id: number;
      state: CommitCheckState;
      selections: SerializedChangeSelection[];
      summary: CommitSelectionSummary;
      /** 仅 partial 时携带：按所选代码块 / 行构造的完整文件文本 */
      text?: string;
    }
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
  inline?: DiffInlineChange[];
  error?: string;
}
