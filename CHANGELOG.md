# Changelog

## 1.0.0

### 新增

- 整合 `vscode-starttool` 与 `vscode-gittool` 为单扩展 `IDEA-tool-for-vscode`，统一使用发布者 `Moxiao` 与 IDEA 启动图标
- IDEA 风格运行/调试配置管理、多语言入口识别、工具链选择、构建与依赖窗口、IDEA 调试台
- Git Log 提交图谱三栏视图、Git Blame 行内注释与提交联动、IDEA 风格 Commit 工具窗口
- GitHub Actions 通过 Marketplace Trusted Publishing（OIDC）自动打包并发布 VS Code Marketplace 与 GitHub Release

### 兼容

- 保留原命令命名空间 `starttool.*`、`gitJetLog.*` 与既有配置键，原有用户配置可继续使用
- 统一扩展输出目录为 `dist/`，Webview 静态资源统一由 `media/` 与 `dist/webview/` 提供
