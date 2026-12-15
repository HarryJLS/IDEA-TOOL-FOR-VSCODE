# Changelog

## 1.0.6

### 新增

- Git Log 默认改为在底部面板的 **Git Log** 标签页中展示（与「终端」「IDEA 调试」并列），不再占用编辑器标签页；直接点开该标签页即可查看，多根工作区下沿用上次查看的仓库，切到别的标签页后释放页面内存，切回时自动恢复到之前查看的分支。新增配置 `gitJetLog.openInPanel`（默认 `true`），关闭后恢复为在编辑器标签页中打开，`gitJetLog.openInBelowGroup` 仅在该模式下生效

### 优化

- 底部面板中的 Git Log 页面跟随面板背景，与相邻的标签页保持一致；面板被移到窗口左右两侧时自动改为「分支 / 提交 / 文件变更」纵向布局（编辑器标签页模式不受影响）
- 从底部面板中的 Git Log 打开 diff 时显示在当前活动的编辑组
- Git Log 页面不在前台时，Commit 工具窗口里的提交、回滚、储藏不再触发后台读取，等页面重新显示后再刷新

### 测试

- 新增底部面板 Git Log 的单元测试（`tests/logPanelView.test.cjs`）
- 扩展宿主冒烟测试补充「点击活动栏图标后面板标签页加载提交历史」的校验

## 1.0.2

### 新增

- 新增 IDEA 风格 **复制引用（Copy Reference）**：`⌥⌘⇧C` / `Ctrl+Alt+Shift+C` 或编辑器右键即可复制光标处符号的完全限定引用（如 `com.zhongan.castle.zeus.ops.api.controller.ZenithRuleController#bindChatId`），支持 Java / Kotlin / Scala、Go、Rust、Python、C#、PHP、Ruby 与 TypeScript / JavaScript / Vue；光标在符号引用上时自动解析定义，无语言服务时 Java / Kotlin 退化为轻量文本解析。

## 1.0.1

### 优化

- 统一使用 `esbuild` 打包扩展宿主入口（`dist/extension.js`）与 Git Webview，`vscode:prepublish` 启用 `--production` 压缩并移除失效 sourcemap 引用与无用文件，VSIX 改为 `--no-dependencies` 打包，大幅缩减包体与文件数
- `npm run watch` 改为同时监听扩展宿主与 Git Webview 源码变更
- 区分编辑器右上角工具栏中 **Git Log**（`$(git-branch)`）与 **Git Blame**（`$(account)`）图标，避免两个相同图标并排混淆
- `src/extension.ts` 为 Git 与 IDEA 启动两个子系统增加独立异常隔离，互不阻塞激活
- 精简 `package.json` 冗余的 `activationEvents`，并补充 Marketplace `galleryBanner` 深色横幅配置

### 修正

- `.github/workflows/release.yml` 补充 `main` 分支 `push` 与 `pull_request` 自动校验（仅运行类型检查、测试与打包，不触发发布），并与 `AGENTS.md` 保持一致
- 补充 `README.md` 缺失的 `starttool.python` 配置项说明，统一错误提示前缀与 `LICENSE` 版权人大小写（`Moxiao`）
- `test/host.cjs` 宿主冒烟测试补充 `gitJetLog.*` 命令注册断言并适配打包后的扩展结构

## 1.0.0

### 新增

- 整合 `vscode-starttool` 与 `vscode-gittool` 为单扩展 `IDEA-tool-for-vscode`，统一使用发布者 `Moxiao` 与 IDEA 启动图标
- IDEA 风格运行/调试配置管理、多语言入口识别、工具链选择、构建与依赖窗口、IDEA 调试台
- Git Log 提交图谱三栏视图、Git Blame 行内注释与提交联动、IDEA 风格 Commit 工具窗口
- GitHub Actions 通过 Marketplace Trusted Publishing（OIDC）自动打包并发布 VS Code Marketplace 与 GitHub Release

### 兼容

- 保留原命令命名空间 `starttool.*`、`gitJetLog.*` 与既有配置键，原有用户配置可继续使用
- 统一扩展输出目录为 `dist/`，Webview 静态资源统一由 `media/` 与 `dist/webview/` 提供
