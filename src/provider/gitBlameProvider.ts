import * as path from 'path';
import * as vscode from 'vscode';
import { blameFile, type BlameLine } from '../git/blame';
import { GitCliService } from '../git/gitService';
import { blameColumnWidth, blameDateColors, blameLabel, type BlameDateColor } from '../git/blamePresentation';

interface BlameSession {
  document: vscode.TextDocument;
  git?: GitCliService;
  gitDir?: string;
  lines: BlameLine[];
  byLine?: Map<number, BlameLine>;
  decorationCache?: Map<number, vscode.DecorationOptions>;
  dateColors: Map<string, BlameDateColor>;
  version: number;
  request: number;
  abortController?: AbortController;
  columnWidth: number;
  timer?: ReturnType<typeof setTimeout>;
}

interface SharedRepoWatcher {
  sessions: Set<BlameSession>;
  disposables: vscode.Disposable[];
}

const MAX_DECORATION_CACHE = 400;

/** 仅对用户主动开启的文件读取 blame；关闭文件即释放缓存。 */
export class GitBlameProvider implements vscode.Disposable {
  private readonly sessions = new Map<string, BlameSession>();
  private readonly repoServices = new Map<string, GitCliService>();
  private readonly repoWatchers = new Map<string, SharedRepoWatcher>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly decoration = vscode.window.createTextEditorDecorationType({
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
    before: {
      color: new vscode.ThemeColor('editor.foreground'),
      backgroundColor: new vscode.ThemeColor('editorGutter.background'),
      margin: '0 4px 0 0',
      fontStyle: 'normal',
      fontWeight: 'normal',
      border: '1px solid transparent',
    },
  });
  private disposed = false;

  constructor(
    private readonly revealCommit: (repoRoot: string, hash: string, file: string) => Promise<void>,
    private readonly output: vscode.OutputChannel,
  ) {
    this.disposables.push(
      this.decoration,
      vscode.commands.registerCommand('gitJetLog.toggleBlame', () => this.toggle()),
      vscode.commands.registerCommand('gitJetLog.showBlameCommit', (uri?: string, line?: number) => this.showCommit(uri, line)),
      vscode.window.onDidChangeActiveTextEditor(() => this.updateContext()),
      vscode.window.onDidChangeVisibleTextEditors((editors) => {
        for (const editor of editors) {
          const session = this.sessions.get(editor.document.uri.toString());
          if (session) void this.refresh(session);
        }
      }),
      vscode.window.onDidChangeTextEditorVisibleRanges((e) => {
        const session = this.sessions.get(e.textEditor.document.uri.toString());
        if (session) this.decorate(e.textEditor, session);
      }),
      vscode.window.onDidChangeTextEditorSelection((e) => {
        // 行首注释是 VS Code 的 before decoration，点击会映射到该行第 0 列。
        // 注意：blame 装饰不依赖光标位置，无需在每次移动光标时重绘全部可见行。
        const selection = e.selections[0];
        if (e.kind === vscode.TextEditorSelectionChangeKind.Mouse && e.selections.length === 1
          && selection.isEmpty && selection.active.character === 0) {
          const key = e.textEditor.document.uri.toString();
          if (this.sessions.has(key)) void this.showCommit(key, selection.active.line);
        }
      }),
      vscode.workspace.onDidChangeTextDocument((e) => {
        const session = this.sessions.get(e.document.uri.toString());
        if (!session || !e.contentChanges.length) return;
        this.schedule(session);
      }),
      vscode.workspace.onDidSaveTextDocument((doc) => {
        const session = this.sessions.get(doc.uri.toString());
        if (session) {
          if (session.timer) {
            clearTimeout(session.timer);
            session.timer = undefined;
          }
          session.version = -1;
          void this.refresh(session);
        }
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => this.remove(doc.uri.toString())),
    );
    this.updateContext();
  }

  private async toggle(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.uri.scheme !== 'file') return;
    const key = editor.document.uri.toString();
    if (this.sessions.has(key)) {
      this.remove(key);
      return;
    }
    const session: BlameSession = { document: editor.document, lines: [], dateColors: new Map(), version: -1, request: 0, columnWidth: 1 };
    this.sessions.set(key, session);
    this.updateContext();
    await this.refresh(session, true);
  }

  private attachRepoWatcher(gitDir: string, session: BlameSession): void {
    session.gitDir = gitDir;
    let shared = this.repoWatchers.get(gitDir);
    if (!shared) {
      const watcher = vscode.workspace.createFileSystemWatcher(
        // 仅监听 HEAD 与 refs，避免 git add 频繁改写 index 时清空重跑所有文件的 Blame
        new vscode.RelativePattern(gitDir, '{HEAD,packed-refs,refs/**}'),
      );
      const sessions = new Set<BlameSession>();
      const onRepoChange = (): void => {
        for (const s of sessions) this.schedule(s);
      };
      shared = {
        sessions,
        disposables: [
          watcher,
          watcher.onDidChange(onRepoChange),
          watcher.onDidCreate(onRepoChange),
          watcher.onDidDelete(onRepoChange),
        ],
      };
      this.repoWatchers.set(gitDir, shared);
    }
    shared.sessions.add(session);
  }

  private detachRepoWatcher(session: BlameSession): void {
    const gitDir = session.gitDir;
    if (!gitDir) return;
    session.gitDir = undefined;
    const shared = this.repoWatchers.get(gitDir);
    if (!shared) return;
    shared.sessions.delete(session);
    if (shared.sessions.size === 0) {
      for (const d of shared.disposables) d.dispose();
      this.repoWatchers.delete(gitDir);
    }
  }

  private async refresh(session: BlameSession, reportError = false): Promise<void> {
    if (!this.isCurrent(session)) return;
    if (!vscode.window.visibleTextEditors.some((editor) => editor.document === session.document)) return;
    if (session.version === session.document.version) {
      this.decorateVisible(session);
      return;
    }
    session.abortController?.abort();
    const controller = new AbortController();
    session.abortController = controller;
    const token = ++session.request;
    const version = session.document.version;
    const contents = session.document.getText();
    try {
      let git = session.git;
      if (!git) {
        const root = (await new GitCliService(path.dirname(session.document.uri.fsPath))
          .run(['rev-parse', '--show-toplevel'], undefined, { signal: controller.signal })).trim();
        if (!this.isCurrent(session) || token !== session.request) return;
        git = this.repoServices.get(root);
        if (!git) {
          git = new GitCliService(root);
          this.repoServices.set(root, git);
        }
        session.git = git;
        // 使用实际 git dir，同时兼容 .git 为文件的 worktree。
        const gitDir = (await git.run(['rev-parse', '--absolute-git-dir'], undefined, { signal: controller.signal })).trim();
        if (!this.isCurrent(session) || token !== session.request) return;
        this.attachRepoWatcher(gitDir, session);
      }
      const file = path.relative(git.root, session.document.uri.fsPath).split(path.sep).join('/');
      const lines = await blameFile(git, file, contents, controller.signal);
      if (!this.isCurrent(session) || token !== session.request || version !== session.document.version) return;
      session.lines = lines;
      session.byLine = new Map(lines.map((entry) => [entry.line, entry]));
      session.decorationCache = new Map();
      session.columnWidth = blameColumnWidth(lines);
      session.dateColors = blameDateColors(lines);
      session.version = version;
      this.decorateVisible(session);
    } catch (e) {
      if (!this.isCurrent(session) || token !== session.request || controller.signal.aborted) return;
      const message = e instanceof Error ? e.message : String(e);
      this.output.appendLine(`Git Blame：${message}`);
      if (reportError) {
        this.remove(session.document.uri.toString());
        void vscode.window.showWarningMessage(`Git Blame：无法读取该文件的提交归属。${message}`);
      }
    } finally {
      if (session.abortController === controller) session.abortController = undefined;
    }
  }

  private schedule(session: BlameSession): void {
    if (!this.isCurrent(session)) return;
    session.abortController?.abort();
    session.abortController = undefined;
    session.request++;
    session.version = -1;
    session.lines = [];
    session.byLine = undefined;
    session.decorationCache = undefined;
    session.dateColors.clear();
    this.decorateVisible(session);
    if (session.timer) clearTimeout(session.timer);
    session.timer = setTimeout(() => {
      session.timer = undefined;
      void this.refresh(session);
    }, 600);
  }

  private decorateVisible(session: BlameSession): void {
    for (const editor of vscode.window.visibleTextEditors) {
      if (editor.document === session.document) this.decorate(editor, session);
    }
  }

  private getLineMap(session: BlameSession): Map<number, BlameLine> {
    if (!session.byLine) {
      session.byLine = new Map(session.lines.map((entry) => [entry.line, entry]));
    }
    return session.byLine;
  }

  private decorate(editor: vscode.TextEditor, session: BlameSession): void {
    const columnWidth = `${session.columnWidth}ch`;
    const annotations: vscode.DecorationOptions[] = [];
    // 刷新期间保留注释列宽，避免代码左右跳动；原生行号始终由 VS Code 管理。
    if (!session.lines.length) {
      for (const visible of editor.visibleRanges) {
        for (let index = visible.start.line; index <= Math.min(visible.end.line, session.document.lineCount - 1); index++) {
          annotations.push({
            range: new vscode.Range(index, 0, index, 0),
            renderOptions: { before: { contentText: '\u00a0', width: columnWidth } },
          });
        }
      }
    }
    if (session.lines.length) {
      const byLine = this.getLineMap(session);
      const cache = (session.decorationCache ??= new Map());
      const docUriStr = session.document.uri.toString();
      const maxLine = session.document.lineCount - 1;
      const seen = new Set<number>();

      // 只按可见行范围 O(V) 索引，避免大文件滚动时全量遍历 20,000 行并重复构建 MarkdownString
      for (const visible of editor.visibleRanges) {
        const end = Math.min(visible.end.line, maxLine);
        for (let lineNum = visible.start.line; lineNum <= end; lineNum++) {
          if (seen.has(lineNum)) continue;
          seen.add(lineNum);

          let option = cache.get(lineNum);
          if (option) {
            // 命中时刷新 LRU 位置，保持视口附近的行常驻
            cache.delete(lineNum);
            cache.set(lineNum, option);
          } else {
            const line = byLine.get(lineNum);
            if (!line) continue;
            const hover = new vscode.MarkdownString();
            if (line.uncommitted) {
              hover.appendText('此行包含尚未提交的修改，没有可跳转的提交记录。');
            } else {
              hover.appendText(`${line.author} · ${line.date}\n${line.hash}\n${line.summary}\n\n`);
              const args = encodeURIComponent(JSON.stringify([docUriStr, line.line]));
              hover.appendMarkdown(`[在 Git Log 中查看此提交](command:gitJetLog.showBlameCommit?${args})`);
              hover.isTrusted = { enabledCommands: ['gitJetLog.showBlameCommit'] };
            }
            const tint = line.uncommitted ? undefined : session.dateColors.get(line.date);
            option = {
              range: new vscode.Range(line.line, 0, line.line, 0),
              hoverMessage: hover,
              renderOptions: {
                before: { contentText: blameLabel(line), width: columnWidth },
                dark: { before: { backgroundColor: tint?.dark
                  ?? new vscode.ThemeColor('editorGutter.background') } },
                light: { before: { backgroundColor: tint?.light
                  ?? new vscode.ThemeColor('editorGutter.background') } },
              },
            };
            cache.set(lineNum, option);
            if (cache.size > MAX_DECORATION_CACHE) {
              const oldest = cache.keys().next().value;
              if (oldest !== undefined) cache.delete(oldest);
            }
          }
          annotations.push(option);
        }
      }
    }
    editor.setDecorations(this.decoration, annotations);
  }

  private async showCommit(uri?: string | vscode.Uri, line?: number): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    const key = typeof uri === 'string' ? uri : editor?.document.uri.toString();
    if (!key) return;
    const session = this.sessions.get(key);
    if (!session || session.version !== session.document.version) return;
    const targetLine = typeof line === 'number' ? line : editor?.selection.active.line;
    if (targetLine === undefined) return;
    const record = this.getLineMap(session).get(targetLine);
    if (!record || record.uncommitted || !session.git) return;
    try {
      const file = record.filename || path.relative(session.git.root, session.document.uri.fsPath).split(path.sep).join('/');
      await this.revealCommit(session.git.root, record.hash, file);
    } catch (e) {
      void vscode.window.showErrorMessage(`Git Blame 跳转失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private isCurrent(session: BlameSession): boolean {
    return !this.disposed && this.sessions.get(session.document.uri.toString()) === session;
  }

  private remove(key: string): void {
    const session = this.sessions.get(key);
    if (!session) return;
    session.abortController?.abort();
    session.abortController = undefined;
    if (session.timer) clearTimeout(session.timer);
    this.detachRepoWatcher(session);
    session.request++;
    this.sessions.delete(key);
    for (const editor of vscode.window.visibleTextEditors) {
      if (editor.document.uri.toString() === key) {
        editor.setDecorations(this.decoration, []);
      }
    }
    this.updateContext();
  }

  private updateContext(): void {
    const uri = vscode.window.activeTextEditor?.document.uri.toString();
    void vscode.commands.executeCommand('setContext', 'gitJetLog.blameEnabled', !!uri && this.sessions.has(uri));
  }

  dispose(): void {
    this.disposed = true;
    for (const key of [...this.sessions.keys()]) this.remove(key);
    for (const shared of this.repoWatchers.values()) {
      for (const d of shared.disposables) d.dispose();
    }
    this.repoWatchers.clear();
    this.repoServices.clear();
    for (const disposable of this.disposables) disposable.dispose();
  }
}
