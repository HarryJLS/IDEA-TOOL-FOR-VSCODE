# 仓库贡献指南

## 项目概览

`IDEA-tool-for-vscode` 将两套独立功能整合进同一个 VS Code 扩展，发布者 `Moxiao`，扩展 ID `Moxiao.idea-tool-for-vscode`：

- **IDEA 启动/调试/构建**（源自 `vscode-starttool`）：配置管理、多语言入口识别、工具链选择、运行/调试启动、IDEA 调试台、构建与依赖窗口。
- **Git Log / Blame / Commit**（源自 `vscode-gittool`）：JetBrains 风格 Git Log 三栏图谱、Git Blame 行内注释与提交联动、Commit 工具窗口。
- 两套功能使用独立命名空间 `starttool.*` 与 `gitJetLog.*`，共享扩展入口、构建产物目录 `dist/` 与 `media/` 静态资源目录。

## 整体架构与数据流

`src/extension.ts` 是统一入口：调用 `activateGitJetLog(context)` 和 `activateStarttool(context)`，卸载时调用 `deactivateGitJetLog()`。IDEA 启动功能在未受信任工作区中延迟到信任授予后再初始化；Git 功能只注册命令与 Provider，仅在用户打开面板或开启 Blame 时读取仓库。

### 目录结构

```
src/
  extension.ts               统一扩展入口
  starttoolExtension.ts      IDEA 启动/调试/构建扩展入口（原 extension.ts）
  gitJetLogExtension.ts      Git 功能扩展入口（原 gittool extension.ts）
  model.ts / store.ts / idea.ts / discovery.ts / toolchains.ts / launchPlan.ts / launcher.ts
  buildModel.ts / buildRunner.ts / buildView.ts
  configPanel.ts / debugPanel.ts / debugger.ts / runWidget.ts / ideaSdk.ts / javaSdk.ts
  git/                       Git CLI 封装、日志解析、图谱布局、分支、文件树、diff、blame、commit
  panel/                     Git Log Webview 面板（gitLogPanel.ts、html.ts）
  provider/                  GitContentProvider、DiffNavigator、GitBlameProvider
  views/                     Git Log 入口视图、Commit 工具窗口提供者与 HTML
  webview/                   Git Webview 前端源码（main.ts、commitMain.ts 等）
  types.ts                   Git 端与 Webview 共享类型
media/
  *.js / *.svg / icon.png    starttool Webview 脚本与图标
  style.css / commit.css     Git Webview 样式
  git-log.svg / git-commit.svg  活动栏图标
  screenshots/               README 功能截图
test/                        启动/构建/Git 无宿主单元测试（*.test.ts）与扩展宿主冒烟测试
tests/                       Git 功能回归测试（node:test，加载 src 源码）
dist/                        tsc + esbuild 生成产物，不要编辑
```

`tsc` 将扩展端（含 `src/webview/*.ts`）编译到 `dist/`，`esbuild` 随后把 `src/webview/main.ts` 与 `commitMain.ts` 打包为浏览器 IIFE 覆盖 `dist/webview/main.js` 与 `commitMain.js`。Git Webview HTML 引用 `media/style.css`、`media/commit.css` 与 `dist/webview/*.js`。

## 构建与测试命令

使用 Node.js 22（CI 环境），本地 `npm ci` 安装依赖。

- `npm run check`：TypeScript 类型检查，不生成文件。
- `npm run compile`：`tsc -p . && node esbuild.js`，生成 `dist/` 与 Git Webview 打包产物。
- `npm test`：运行启动/构建测试（`tsx --test test/*.test.ts`）和 Git 测试（`node --test tests/*.test.cjs`）。
- `npm run test:host`：编译后在 VS Code 扩展宿主运行冒烟测试；可用 `STARTTOOL_VSCODE` 指定 VS Code 可执行文件。
- `npm run package`：`vsce package`，触发 `vscode:prepublish` 编译并生成 `.vsix`。
- `npm run publish:marketplace`：本地发布；Marketplace 已启用 Trusted Publishing，推荐通过 GitHub Actions OIDC 发布。

修改功能后至少运行 `npm run check` 与相关测试；涉及 Webview/扩展生命周期时运行 `npm run test:host`。

## 代码风格与约定

- 两个来源模块保留各自既有风格：`src/*.ts`（starttool 部分）使用双引号、分号、2 空格缩进；`src/git`、`src/panel`、`src/provider`、`src/views`、`src/webview`（git 部分）使用单引号、分号、2 空格缩进。新增代码跟随相邻文件风格。
- TypeScript `strict: true`，目标 ES2022，CommonJS，输出到 `dist/`。
- 不要修改 `dist/`、`*.vsix`、`node_modules/`；不要提交生成的 VSIX。
- 资源路径统一：Webview 静态资源位于 `media/`，Git Webview 脚本位于 `dist/webview/`，不要重新引入 `out/` 目录。
- 扩展命令命名空间保持不变：`starttool.*` 与 `gitJetLog.*`；配置键与上下文键保持稳定，避免破坏用户已有配置。
- Git 日志/图谱/Blame 逻辑应保持纯函数或可注入依赖，便于 `tests/` 直接通过 `loadSource` 测试；不要引入 native 依赖或后台轮询。
- 配置字段调整需同时检查模型、XML 兼容、配置表单和启动规划（涉及 `model.ts`、`idea.ts`、`configPanel.ts`、`launchPlan.ts`）。

## 测试要求

- 使用 `node:test` 与 `node:assert/strict`。
- `test/*.test.ts`：启动配置、XML 双向读写、工具链、构建模型/执行、配置面板、扩展宿主冒烟测试（`test/host.cjs`）。
- `tests/*.test.cjs`：Git 服务、日志解析、图谱、分支、文件树、diff 导航、Blame、Commit、Webview UI 契约；通过 `tests/helpers.cjs` 与 esbuild 加载源码。
- 文件系统与 Git 测试使用临时目录，并在 `t.after` 中清理。
- 修改命令注册时同步检查 `package.json` 的 `contributes.commands` 与 `test/build.test.ts` 的命令注册校验。

## 提交与发布规范

- Git 提交使用 Conventional Commits 前缀（`feat:`、`fix:`、`ci:`、`docs:` 等），简洁祈使句描述行为变化。
- 发布标签必须与 `package.json` 版本一致：`vX.Y.Z`。标签推送触发 `.github/workflows/release.yml`：
  1. `npm ci`、`npm run check`、`npm test`；
  2. 校验标签版本与 `package.json` 一致；
  3. `npm run package` 生成 VSIX 并上传 artifact；
  4. 创建 GitHub Release 并上传 VSIX；
  5. 通过 Marketplace Trusted Publishing 执行 `vsce publish --oidc --packagePath` 发布到 VS Code Marketplace（发布者 `Moxiao`）。
- Trusted Publishing 策略位于 Marketplace 发布者的 Trusted Publishing 页：Repository owner `HarryJLS`、Repository `IDEA-TOOL-FOR-VSCODE`、Workflow `release.yml`（Environment 留空）；工作流需要 `permissions: id-token: write`，不需要 `VSCE_PAT` Secret。`workflow_dispatch` 可用当前 `package.json` 版本手动重发（同名版本 Marketplace 已存在时会失败，需先提升版本）。
- 修改用户可见功能时同步更新 `README.md` 与 `CHANGELOG.md`；截图放入 `media/screenshots/` 并在 README 引用。
