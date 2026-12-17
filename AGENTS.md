# 仓库贡献指南

## 项目概览

`IDEA-tool-for-vscode` 将两套独立功能整合进同一个 VS Code 扩展，发布者 `Moxiao`，扩展 ID `Moxiao.idea-tool-for-vscode`：

- **IDEA 启动/调试/构建**（源自 `vscode-starttool`）：配置管理、多语言入口识别、工具链选择、运行/调试启动、IDEA 调试台、构建与依赖窗口。
- **Git Log / Blame / Commit**（源自 `vscode-gittool`）：JetBrains 风格 Git Log 三栏图谱（默认展示在底部面板标签页，可配置为编辑器标签页）、Git Blame 行内注释与提交联动、Commit 工具窗口。
- 两套功能使用独立命名空间 `starttool.*` 与 `gitJetLog.*`，共享扩展入口、构建产物目录 `dist/` 与 `media/` 静态资源目录。

## 整体架构与数据流

`src/extension.ts` 是统一入口：调用 `activateGitJetLog(context)` 和 `activateStarttool(context)`，卸载时调用 `deactivateGitJetLog()`。IDEA 启动功能在未受信任工作区中延迟到信任授予后再初始化；Git 功能只注册命令与 Provider，仅在用户打开 Git Log 页面或开启 Blame 时读取仓库。

Git Log 页面逻辑（`GitLogPanel`）与承载它的容器解耦：同一套页面通过 `GitLogHost` 既可以开在编辑器标签页（`WebviewPanel`），也可以开在底部面板标签页（`WebviewView`，默认，由 `gitJetLog.openInPanel` 控制）。同一时刻只存在一个 Git Log 页面，两种位置之间切换时会先结束另一个位置上的页面。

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
  panel/                     Git Log Webview 页面（gitLogPanel.ts 页面逻辑与编辑器标签页宿主、gitLogPanelView.ts 底部面板标签页宿主、html.ts）
  provider/                  GitContentProvider、DiffNavigator、GitBlameProvider
  views/                     Git Log 入口视图、Commit 工具窗口提供者与 HTML
  webview/                   Git Webview 前端源码（main.ts、commitMain.ts 等）
  theme/                     VS Code 主题 → Monaco 主题映射（纯函数，供 IDEA Diff 使用）
  types.ts                   Git 端与 Webview 共享类型
media/
  *.js / *.svg / icon.png    starttool Webview 脚本与图标
  style.css / commit.css     Git Webview 样式
  git-log.svg / git-commit.svg  活动栏图标（git-log.svg 同时用作面板标签页图标）
  screenshots/               README 功能截图
test/                        启动/构建/Git 无宿主单元测试（*.test.ts）与扩展宿主冒烟测试
tests/                       Git 功能回归测试（node:test，加载 src 源码）
dist/                        tsc + esbuild 生成产物，不要编辑
```

`esbuild.js` 统一打包扩展宿主入口（`src/extension.ts -> dist/extension.js`，Node/CJS，`vscode` external）和两个浏览器端 Git Webview（`dist/webview/main.js`、`dist/webview/commitMain.js`，IIFE），非 watch 模式下会先清理 `dist/` 避免死文件进入 VSIX。`tsc` 仅用于类型检查（`npm run check`）。Git Webview HTML 引用 `media/style.css`、`media/commit.css` 与 `dist/webview/*.js`。

## 构建与测试命令

使用 Node.js 22（CI 环境），本地 `npm ci` 安装依赖。

- `npm run check`：TypeScript 类型检查，不生成文件。
- `npm run compile`：`node esbuild.js`，开发模式打包扩展宿主与 Git Webview 到 `dist/`（含 sourcemap）。
- `npm run compile:prod`：`node esbuild.js --production`，生产压缩构建（无 sourcemap）。
- `npm run watch`：`node esbuild.js --watch`，同时监听扩展宿主与 Git Webview 变更。
- `npm test`：运行启动/构建测试（`tsx --test test/*.test.ts`）和 Git 测试（`node --test tests/*.test.cjs`）。
- `npm run test:host`：编译后在 VS Code 扩展宿主运行冒烟测试；可用 `STARTTOOL_VSCODE` 指定 VS Code 可执行文件。
- `npm run package`：`vsce package --no-dependencies`，触发 `vscode:prepublish`（`npm run compile:prod`）并生成无 `node_modules` 冗余文件的 `.vsix`。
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
- 修改用户可见功能时同步更新 `README.md` 与 `CHANGELOG.md`；截图放入 `media/screenshots/` 并在 README 引用。

### 发布注意点

- **不要配置 `VSCE_PAT` 或其他发布 Secret**：本仓库使用 Marketplace Trusted Publishing（GitHub OIDC）。GitHub 仓库里已有的无关 Secret（如测试用的 `TEST`）不参与发布且应删除；历史上传过的 token 应视为泄露并立即撤销。不要把 PAT、token 或 secret 值写进代码、文档、issue 或聊天记录。
- **Trusted Publishing 策略**：位于 Marketplace 发布者页 Trusted Publishing：Provider `GitHub Actions`、Repository owner `HarryJLS`、Repository `IDEA-TOOL-FOR-VSCODE`、Workflow `release.yml`、Environment 留空。若修改工作流文件名、仓库名或新增 Environment，必须同步更新策略，否则 OIDC 换取凭证失败。私有仓库首次 token 交换需在策略创建后 48 小时内完成。
- **工作流权限**：发布 job 必须保留 `permissions: id-token: write`（OIDC）以及 `contents: write`（创建 GitHub Release）；发布步骤使用 `npx vsce publish --oidc --packagePath <vsix>`，不要改回 `--pat "$VSCE_PAT"`。
- **发布者 ID 大小写一致**：`package.json` 的 `publisher` 必须与 Marketplace 发布者标识一致（当前为 `Moxiao`，扩展 ID 为 `Moxiao.idea-tool-for-vscode`）；`test/host.cjs` 中的扩展 ID 和 `README.md` 同步维护。改变 `publisher` 会改变扩展 ID，需要重新打包并重新发布。
- **触发方式**：推送到 `main` 或发起 PR 会运行类型检查、单元测试、VSIX 打包与 artifact 上传，不会创建 Release 或发布到 Marketplace；只有推送与 `package.json` 版本一致的 `v*` 标签（或手动触发 `workflow_dispatch` 且勾选 `publish`）才会自动发布。标准流程：`npm version patch --no-git-tag-version` → 更新 `CHANGELOG.md` → `git commit` → `git tag vX.Y.Z` → `git push origin main --follow-tags`。
- **版本冲突**：Marketplace 不接受同一版本重复发布；失败修复后重跑前需检查该版本是否已成功上传，已成功则先提升 `package.json` 版本再打新标签。`workflow_dispatch` 使用当前版本发布，同样受此限制（同名版本已存在会失败）。
- **README 图片**：打包时 `vsce` 会把 `README.md` 的相对图片链接改写为 GitHub `raw/HEAD` 地址；`media/screenshots/` 通过 `.vscodeignore` 不进入 VSIX，但必须提交并推送到 `main`，否则 Marketplace 页面图片会 404。Marketplace 页面更新可能有几分钟延迟。
- **发布验证**：标签推送后在 Actions 运行日志确认出现 `Published Moxiao.idea-tool-for-vscode vX.Y.Z.`，并检查 `https://marketplace.visualstudio.com/items?itemName=Moxiao.idea-tool-for-vscode`。
- **本地命令**：`npm run check`、`npm test`、`npm run test:host`、`npm run package`；本地 `vsce package` 触发 `vscode:prepublish` 自动编译。修改工作流或发布配置后至少执行 `npm run check` 与 `npm run package`，并确认 VSIX manifest 中 `Publisher="Moxiao"`。
