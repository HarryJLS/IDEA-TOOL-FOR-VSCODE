import * as vscode from 'vscode';
import type { FromWebview, ToWebview } from '../types';
import type { IGitService } from '../git/gitService';
import { GitLogPanel, type GitLogHost } from './gitLogPanel';
import { buildHtml, getNonce } from './html';

/** 供宿主管理方与测试取用，保证与页面逻辑处于同一个模块实例 */
export { GitLogPanel };

/**
 * 面板标签页被直接点开（或随窗口恢复显示）时，对「展示哪个仓库」的判定结果。
 * 这条路径不打扰用户做选择：有上次查看的仓库就沿用，否则由用户通过命令或活动栏图标来选。
 */
export type RepoResolution =
  | { kind: 'repo'; git: IGitService; repoRoot: string }
  | { kind: 'none' }
  | { kind: 'ambiguous' };

/**
 * 底部面板中的 Git Log 宿主。
 *
 * 面板标签页在扩展生命周期内只有一个，但其中的页面会被反复销毁重建：
 * 切到「终端」等别的标签页之后（retainContextWhenHidden=false），或用户隐藏该视图后再显示。
 * 因此宿主对象固定不变，只替换当前接入的视图，页面逻辑持有的分页状态与监听得以跨页面重建保留。
 */
class PanelTabHost implements GitLogHost {
  readonly placement = 'panel' as const;

  private view: vscode.WebviewView | undefined;
  private readonly messageListeners = new Set<(msg: FromWebview) => void>();
  private readonly suspendListeners = new Set<() => void>();
  private readonly closeListeners = new Set<() => void>();
  /** 当前视图上的事件订阅；替换视图时整体释放 */
  private viewDisposables: vscode.Disposable[] = [];

  /** 接入刚解析出的面板视图，并把页面事件桥接给仍在监听的页面逻辑 */
  attach(view: vscode.WebviewView): void {
    this.detachView();
    this.view = view;

    view.webview.onDidReceiveMessage(
      (msg: FromWebview) => {
        for (const listener of this.messageListeners) listener(msg);
      },
      undefined,
      this.viewDisposables,
    );
    view.onDidChangeVisibility(
      () => {
        // 不可见期间页面上下文会被 VS Code 回收，重新可见后将重新加载并再发一次 ready
        if (!view.visible) this.notifySuspended();
      },
      undefined,
      this.viewDisposables,
    );
    view.onDidDispose(
      () => {
        if (this.view !== view) return;
        this.view = undefined;
        this.detachView();
        // 视图被隐藏后还会重新解析，这里只宣告页面失效，不结束页面逻辑
        this.notifySuspended();
      },
      undefined,
      this.viewDisposables,
    );
  }

  get viewColumn(): undefined {
    // 底部面板不占用任何编辑组
    return undefined;
  }

  get visible(): boolean {
    return this.view?.visible === true;
  }

  post(msg: ToWebview): void {
    // 页面尚未创建或已被回收时投递会失败，静默忽略
    void this.view?.webview.postMessage(msg).then(undefined, () => undefined);
  }

  reveal(): void {
    // 面板视图的显示由 GitLogPanelViewProvider 通过聚焦命令完成，这里无需处理
  }

  onSuspended(listener: () => void): vscode.Disposable {
    this.suspendListeners.add(listener);
    return { dispose: () => { this.suspendListeners.delete(listener); } };
  }

  onDidReceiveMessage(listener: (msg: FromWebview) => void): vscode.Disposable {
    this.messageListeners.add(listener);
    return { dispose: () => { this.messageListeners.delete(listener); } };
  }

  onClosed(listener: () => void): vscode.Disposable {
    this.closeListeners.add(listener);
    return { dispose: () => { this.closeListeners.delete(listener); } };
  }

  /** 关闭面板页面（扩展卸载时使用）；视图本身由 VS Code 随扩展销毁，这里只结束页面逻辑并摘掉订阅 */
  dispose(): void {
    this.detachView();
    this.view = undefined;
    for (const listener of this.closeListeners) listener();
  }

  private detachView(): void {
    for (const d of this.viewDisposables) d.dispose();
    this.viewDisposables = [];
  }

  private notifySuspended(): void {
    for (const listener of this.suspendListeners) listener();
  }
}

/**
 * 底部面板「Git Log」标签页的视图提供者，与「终端」「IDEA 调试」并列。
 *
 * 页面逻辑仍是 GitLogPanel，这里只负责：
 * - 把三栏页面挂到面板视图上，并在页面重建后自动重新挂载；
 * - 面板标签页被直接点开（或随窗口恢复显示）时，选定要展示的仓库；
 * - 打开时把底部面板切换到该标签页。
 *
 * 低资源策略与编辑器标签页一致：retainContextWhenHidden=false，
 * 切到别的标签页后页面上下文立即释放，切回来时重新加载。
 */
export class GitLogPanelViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewId = 'gitJetLog.logPanel';
  /** 工作区状态中记录「面板上最近展示的仓库」所用的键 */
  static readonly lastRepoKey = 'gitJetLog.lastRepoRoot';

  private view: vscode.WebviewView | undefined;
  private viewDisposables: vscode.Disposable[] = [];
  /** 进行中的自动选定仓库，避免页面连续重建时重复处理 */
  private autoOpening: Promise<void> | undefined;
  private disposed = false;
  private readonly host = new PanelTabHost();

  constructor(
    private readonly extensionUri: vscode.Uri,
    /** 与扩展共用的输出通道，用法与编辑器标签页一致 */
    private readonly output: vscode.OutputChannel,
    /** 按工作区保存的状态：用来记住面板上最近展示的仓库 */
    private readonly workspaceState: vscode.Memento,
    /** 面板标签页被直接点开（或随窗口恢复显示）时，用它判定要展示的仓库 */
    private readonly resolveRepo: () => Promise<RepoResolution>,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.mount(view);
  }

  /**
   * 在底部面板标签页中展示指定仓库的 Git Log，必要时切换到该标签页。
   * 页面尚未就绪时，定位请求会先记录下来，等页面就绪后自动完成。
   */
  async show(git: IGitService, repoRoot: string, commitHash?: string, commitFile?: string): Promise<void> {
    // 记住这次展示的仓库：之后点开标签页或重新加载窗口时直接恢复它，不必再让用户选择
    void this.workspaceState.update(GitLogPanelViewProvider.lastRepoKey, repoRoot).then(undefined, () => undefined);

    // 保证同一时刻只有一个 Git Log 页面：开在编辑器标签页的页面会被关闭，换仓库时结束旧的页面逻辑
    let instance = GitLogPanel.select(this.host, repoRoot);

    if (!instance) {
      instance = GitLogPanel.open(this.host, git, repoRoot, this.output, commitHash, commitFile);
      // 页面此刻可见说明它正在前台运行，不会再发来 ready，需要主动初始化；
      // 尚未创建或已切到后台的页面会在重新加载后自行初始化
      if (this.host.visible) await instance.handleWebviewReady();
    } else if (commitHash) {
      // 同一仓库再次打开（例如 Blame 连续跳转）：直接定位到目标提交
      await instance.revealCommit(commitHash, commitFile);
    }

    // 把底部面板切换到 Git Log 标签页
    await this.focus();
  }

  dispose(): void {
    // 标记已卸载：尚未完成的自动选定仓库醒来后不再展示
    this.disposed = true;
    this.clearViewDisposables();
    // 关闭面板页面；宿主会先结束挂在它上面的页面逻辑，再释放视图
    this.host.dispose();
  }

  /** 把页面挂到面板视图上；视图每次被重新解析（例如隐藏后再显示）都会走这里 */
  private mount(view: vscode.WebviewView): void {
    this.view = view;
    // 同一个视图被重复挂载时先摘掉旧订阅，避免页面消息被重复处理
    this.clearViewDisposables();

    view.webview.options = {
      enableScripts: true,
      // 切到别的标签页后销毁页面上下文（retainContextWhenHidden=false）由注册视图提供者时的选项决定
      localResourceRoots: [
        vscode.Uri.joinPath(this.extensionUri, 'media'),
        vscode.Uri.joinPath(this.extensionUri, 'dist'),
      ],
    };
    view.webview.html = buildHtml(view.webview, this.extensionUri, getNonce(), 'panel');

    // 接入新的面板视图，后续的页面事件才能送达页面逻辑
    this.host.attach(view);

    this.viewDisposables.push(
      // 监听页面就绪：用户直接点开标签页时页面先于页面逻辑存在，需要补建
      this.host.onDidReceiveMessage((msg) => {
        if (msg.type === 'ready') this.onPageReady();
      }),
      view.onDidChangeVisibility(
        () => {
          // 页面逻辑被编辑器标签页接管后已结束，面板里只剩无人响应的页面；切回来时按当前工作区重建
          if (view.visible && !this.disposed && !GitLogPanel.isHosting(this.host)) void this.autoOpen();
        },
        undefined,
        this.viewDisposables,
      ),
    );
  }

  /** 页面加载完成；页面逻辑已存在时它自己会处理 ready，这里只补建缺失的情况 */
  private onPageReady(): void {
    if (this.disposed || GitLogPanel.isHosting(this.host)) return;
    void this.autoOpen();
  }

  /**
   * 面板标签页被直接点开（或随窗口恢复显示）时，选定仓库并展示。
   * 这条路径不会弹出选择框：有上次查看的仓库就沿用，否则由用户通过命令或活动栏图标来选。
   */
  private async autoOpen(): Promise<void> {
    if (this.disposed) return;
    if (this.autoOpening) return this.autoOpening;

    this.autoOpening = (async () => {
      try {
        const resolution = await this.resolveRepo();
        // 等待期间用户可能已通过命令或 Blame 主动打开了页面，以用户打开的为准；
        // 扩展卸载后也不再展示
        if (this.disposed || GitLogPanel.isHosting(this.host)) return;

        if (resolution.kind === 'none') {
          this.host.post({ type: 'error', message: '当前工作区未发现 Git 仓库' });
          return;
        }
        if (resolution.kind === 'ambiguous') {
          this.host.post({
            type: 'error',
            message: '工作区中有多个 Git 仓库，请点击活动栏的 Git Log 图标选择要查看的仓库',
          });
          return;
        }
        await this.show(resolution.git, resolution.repoRoot);
      } catch (e) {
        if (!this.disposed) {
          this.host.post({ type: 'error', message: e instanceof Error ? e.message : String(e) });
        }
      } finally {
        this.autoOpening = undefined;
      }
    })();
    return this.autoOpening;
  }

  /** 把底部面板切换到 Git Log 标签页；用户手动隐藏过该视图时，聚焦命令同样会把它重新显示出来 */
  private async focus(): Promise<void> {
    try {
      await vscode.commands.executeCommand(`${GitLogPanelViewProvider.viewId}.focus`);
    } catch {
      // 个别窗口类型下聚焦命令不可用；页面仍会随面板一起显示，不影响功能
    }
  }

  private clearViewDisposables(): void {
    for (const d of this.viewDisposables) d.dispose();
    this.viewDisposables = [];
  }
}
