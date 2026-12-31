# IDEA-tool-for-vscode

<p align="center"><img src="media/icon.png" alt="IDEA-tool-for-vscode" width="128"></p>

在 VS Code 中提供 IntelliJ IDEA 风格的**运行 / 调试 / 构建**体验，并集成**行号槽关联导航（实现类 / MyBatis & iBatis / 领域事件）**、**接口路由检索与一键复制**以及 JetBrains 风格的 **Git Log 提交图谱、Git Blame 与 Commit 工具窗口**。整合自 `vscode-starttool` 与 `vscode-gittool`，使用标准 VS Code 扩展 API 实现，支持多根工作区，仅在受信任的工作区运行。

- 发布者：`Moxiao`（VS Code Marketplace）
- 扩展 ID：`Moxiao.idea-tool-for-vscode`
- 图标：沿用 IDEA Start Tool 扳手图标

## 功能概览

### IDEA 风格启动与调试

- **常驻启动工具栏**：资源管理器 **IDEA 启动** 视图显示当前配置名称、绿色运行 / 调试按钮、重新运行状态与红色停止按钮；编辑器右上角、状态栏同时提供快捷操作入口。
- **入口自动识别**：自动发现 Java / Spring Boot、Go、Rust、Python（Django / FastAPI / Flask）、TypeScript、Vue、React 和 Node.js 项目启动入口，在代码行上方提供 **运行 / 调试 / 编辑配置…** CodeLens，右键行号也可启动。
- **多语言支持**：Java、Go、Rust、Python、TypeScript、Vue、React/Node 的启动参数、工作目录、环境变量、`.env` 多文件合并与多实例开关。
- **工具链选择**：自动扫描系统、JetBrains SDK 目录、nvm / fnm / Volta / SDKMAN / rustup / pyenv / asdf / mise、项目虚拟环境与自定义路径，每个配置可独立选择 Java、Go、Rust、Python、Node.js 版本。
- **`.idea` 兼容**：双向读写 `.run/*.run.xml`、`.idea/runConfigurations/*.xml`、`.idea/workspace.xml`，与 IntelliJ IDEA / GoLand / PyCharm / RustRover / WebStorm 配置互通。

### 配置管理

![IDEA 运行配置面板](media/screenshots/run-config.jpg)

- 点击配置工具栏或执行 **IDEA: 编辑启动配置** 打开双栏配置页面：左侧配置树，右侧按配置类型动态展示表单、环境变量表格、`.env` 文件、多实例与高级调试 JSON。
- 支持新建、复制、删除配置；切换配置或运行前自动保存修改；同一入口可保存多个环境变体（如开发 / 测试）。

### 构建与依赖窗口

![IDEA 构建与依赖窗口及入口 CodeLens](media/screenshots/build.jpg)

- 活动栏 **IDEA 构建** 视图复刻 IDEA 构建窗口，按项目类型展示专属操作：
  - **Maven / Gradle**：生命周期任务、插件、依赖树、wrapper 识别、`-DskipTests` / `-x test` 切换。
  - **Go / Rust / Node / Python**：对应语言的编译、测试、依赖同步、脚本与依赖分组。
- 支持编译项目、同步依赖、执行自定义构建命令、停止构建任务；编辑器右上角与状态栏提供绿锤子编译快捷按钮。

### IDEA 调试台

- 复用 VS Code 原生 DAP 调试器，在底部提供 **IDEA 调试台**：
  - 调试工具栏：重新调试、停止、继续、暂停、单步跳过 / 进入 / 跳出、断点查看、静音断点。
  - **线程和变量**：可拖动分栏，线程切换 + 调用栈跳转、表达式求值 / 监视、作用域变量树（按类型着色、懒加载、复制 / 加入监视）。
  - **控制台**：过滤、自动换行、清空、堆栈 `file:line` 跳转、交互式 REPL 表达式求值。
- 底部 **IDEA 调试** 面板同时提供 **IDEA 线程和变量** 原生视图。

### Copy Reference（复制引用）

- 将光标放在类、方法、字段或任意符号上，按 `⌥⌘⇧C`（Windows / Linux `Ctrl+Alt+Shift+C`），或在编辑器右键选择 **复制引用（Copy Reference）**，即可复制 IDEA 风格的完全限定引用，例如 `com.zhongan.castle.zeus.ops.api.controller.ZenithRuleController#bindChatId`。
- 支持多语言：Java / Kotlin / Scala（包名 + 嵌套类型 + `#成员`）、Go（module + 包路径，含 `(*Type).Method` 指针接收者）、Rust（`crate::` 或 crate 名）、Python（模块路径）、C#、PHP、Ruby，以及 TypeScript / JavaScript / Vue 等语言（工作区相对文件路径 + `#符号`）。
- 光标位于符号引用（方法调用、类型使用等）上时会自动解析到定义处；未安装对应语言服务时，Java / Kotlin 会退化为轻量文本解析，仍可复制所在类与方法。

### 接口路由检索与一键复制

- **路由一键复制 CodeLens**：在 Java / Kotlin（Spring、JAX-RS、Feign）、Go（Gin / Echo、Chi、Gorilla、net/http）、Python（FastAPI、Flask、Django）、Rust（Axum、Actix、Rocket）、TypeScript / JavaScript（NestJS、Express / Koa、Fastify、Hono、Next.js / Nuxt）的接口路由注册行正上方自动显示 **`$(copy) GET /api/v1/users/{id}`** CodeLens 按钮，左键单击即可复制完整路由（自动拼接类前缀、路由组、跨文件挂载及 `application.yml` / `application.properties` 的 `context-path` 或 NestJS `globalPrefix`）。
  - 同一路径绑定多个方法（如 Rust `.route("/todos", get(..).post(..))`）自动合并展示；单行存在 3 个及以上不同路径时弹出列表选择。
  - 可通过 `starttool.routeCodeLens.copyFormat` 切换仅复制路径（`path`，默认，便于直接粘贴至 Apifox / Postman / 前端代码）或同时复制方法与路径（`methodAndPath`），也支持通过命令面板执行 **IDEA: 复制接口路由（Copy Route）**。
  - 非路由文件直接跳过，不触发全仓扫描；路由文件优先秒出单文件结果再异步补齐跨文件前缀。
  - 支持常量拼接声明的路由，例如 `@RequestMapping(value = Constants.ServiceMappingPath.SALE_ACTIVITY_CONFIG_SERVICE + "/queryPlanCode", method = RequestMethod.POST)`：常量定义在工作区内（含嵌套类、互相引用的常量、跨 workspace root 的 share 模块）时自动解析为完整路径。
  - **常量定义在 jar 依赖中时自动解析**：根据导入（或全限定名 / 同包）定位常量类，按需扫描本机 Maven 本地仓库（读取 `~/.m2/settings.xml` 的 `localRepository`，回退 `~/.m2/repository`）与 Gradle 缓存，直接从 jar 内 `.class` 的常量池读取 javac 内联后的 `static final String` 值；`pom.xml` 声明的依赖版本优先，否则取仓库中最高版本。
    - 扫描分阶段进行：显式配置的 jar → `pom.xml` 声明依赖的精确 jar / 依赖目录 → 类包名前缀目录（如 `com/zhongan`）→ 全量兜底，命中即停，只有真的找不到时才遍历整个仓库。
    - 类索引会落盘到扩展全局存储（默认 24 小时有效），重开 VS Code 不再重新扫描仓库；`pom.xml` 依赖声明变化、配置变化、手动「重新索引路由」或工作区变化时自动失效。内存缓存 10 分钟。
    - 可用 `npm run bench:routes -- --project <项目路径>` 复测解析与扫描耗时。
  - 无法解析时（如常量类既不在工作区也找不到 jar）不再丢弃该路由，而是以 `{常量名}` 占位展示（`$(warning)` 图标 + 悬浮提示未解析的常量），复制后需手动替换占位符；可用 `starttool.routeSearch.jarConstants.enabled` 关闭 jar 扫描，或用 `starttool.routeSearch.jarConstants.repositories` 追加仓库目录 / 单个 jar。
- **全局接口路由检索**：按 `⌥⌘⇧F`（Windows / Linux `Ctrl+Alt+Shift+F`），或执行 **IDEA: 检索接口路由（Search Routes）**，打开路由检索窗口。`⌘⇧F` / `Ctrl+Shift+F` 继续使用 VS Code 原来的字符串搜索。
- 将分散声明的前缀与方法路径组合后搜索，例如 Spring 的 `@RequestMapping("/api/users")` + `@GetMapping("/{id}")` 可用 `/api/users/42` 找到；支持直接粘贴 `GET https://localhost:8080/api/users/42?name=test`，自动去除主机、查询参数与片段。
- 支持请求方法、路由片段、控制器 / 处理函数名检索；显示完整路径、请求方法、框架和源文件位置，按回车跳到路由声明行，结果右侧按钮可复制请求方法与完整路由。
- 含未解析常量的路由同样可检索：占位段按通配段匹配，粘贴完整 URL（含真实常量前缀）也能命中；这类结果带 `$(warning)` 图标并在标题统计「N 条含未解析常量」，排序上排在完全解析的同名路由之后。
- 首次打开时建立索引，后续复用未变化文件的解析结果；搜索窗口打开期间响应源码变更，包含未保存修改。支持多根工作区，沿用 `files.exclude` 与 `search.exclude` 中启用的排除模式，默认忽略依赖与构建目录；关闭窗口后停止监听。
- 使用轻量静态解析，无需启动服务或安装语言服务。运行时生成的路由、复杂表达式与自定义框架注册方式可能无法识别；配置类中的前缀以源码默认值为准，不读取运行时环境变量。单文件大小上限为 1 MiB，达到文件 / 结果上限时会在窗口标题提示。

### 行号槽关联导航（实现类 / MyBatis & iBatis / 领域事件）

在编辑器左侧行号槽展示 JetBrains 风格 SVG 图标，并提供行尾内联提示、悬浮弹窗链接、行号槽右键菜单与快捷键双向跳转，无需启动外部服务或额外后台轮询：

- **实现类与方法重写双向跳转**（Java、Kotlin、TypeScript、Rust）：
  - 接口 / Trait / 抽象方法展示绿色 **`I↓`** 图标，父类 / 非抽象方法展示绿色 **`O↓`** 图标，实现类 / 子类及对应方法展示蓝色 **`I↑` / `O↑`** 图标。
  - 支持多层传递继承（`Interface → AbstractClass → ConcreteClass`）与 Java / Kotlin 方法参数个数重载区分。
- **Java MyBatis 3 & iBatis 2 双向跳转**（专注纯导航，不含多余的 SQL 编译或校验功能）：
  - **MyBatis 3（`<mapper namespace>`）**：Java Mapper 接口与方法（含继承父 Mapper 接口的方法） ↔ XML `namespace` 与 `<select/insert/update/delete>`，左侧显示青色鱼形图标 **`↓`/`↑`**。
  - **iBatis 2（`<sqlMap namespace>`）**：支持 `<select/insert/update/delete/statement/procedure>`、DAO 类/接口映射，以及 `SqlMapClientTemplate` / `SqlMapClient` / `SqlSession` 字符串调用（含 `"OrderDAO.selectById"`、`NAMESPACE + ".archiveOld"`、`getStatementName(...)`）与 XML 双向互跳。
  - XML 内部 `⌘/Ctrl + 点击`（或 `F12`）支持 `<include refid>` ↔ `<sql>`、`resultMap` / `extends` ↔ `<resultMap>`、`parameterMap` ↔ `<parameterMap>`。
- **领域事件 / Event 发布 ↔ 监听双向互跳**（Java、Kotlin）：
  - **发布侧**（橙色闪电 **`⚡→`**）：识别 `publishEvent`、`publishDomainEvent`、`publish`、`post`、`fire`、`fireAsync`、`emit`、`dispatch`、`raise`、`registerEvent` 等常见发事件调用，自动解析 `new Event(...)`、`Event.of(...)`、`Event.builder()...build()`、局部变量 / `var` / 增强 `for` 循环变量 / 参数 / 字段类型，直接跳到所有监听方法（仅在存在对应监听方法时展示，避免普通 `.post()` 误报）。
  - **监听侧**（紫色闪电 **`⚡←`**）：识别 Spring `@EventListener`、`@TransactionalEventListener`（含 `classes = X.class`）、`ApplicationListener<E>` / `DomainEventListener<E>`、Guava `@Subscribe`、CDI `@Observes` / `@ObservesAsync`、`@EventHandler` / `@DomainEventHandler` 等，支持事件父类 / 子类多态匹配，反向跳回所有发布位置。
- **交互方式**：
  - **行尾内联提示**（如 `1 个实现`、`→ MyBatis XML`、`2 个事件监听`，`starttool.navigationInlayHints`）：按 `⌘/Ctrl + 点击` 或悬停点击跳转。
  - **悬浮弹窗 & 行号槽右键 / 快捷键**：悬停在图标对应符号上可直接单击目标链接；右键行号槽选择 **IDEA: 跳转到关联目标**，或按 `⌥⌘⇧B`（Windows / Linux `Ctrl+Alt+Shift+B`）；同时接入原生 `⌘F12`（仅补充 MyBatis/iBatis 与事件目标，不与官方 LSP 重复）。
  - **可选单击 CodeLens**：习惯在代码行上方直接左键单击跳转的用户可在设置中开启 `starttool.navigationCodeLens`。

### Git Log、Blame 与 Commit

![Git Log 与 Commit 工具窗口](media/screenshots/git-log-commit.jpg)

*上图为编辑器标签页模式（`gitJetLog.openInPanel` 设为 `false` 时的样子）；默认的底部面板标签页模式尚未配图。*

- **精细化 Git Log 界面**：分支分组采用双色展开/折叠文件夹与数量徽章，分支节点使用线性 SVG 图标；文件树统一图标对齐、层级引导线与柔和变更配色，三栏工具栏、悬浮与选中态保持一致，兼顾深浅色及高对比度主题。
- **Git Log 三栏视图**：默认开在底部面板的 **Git Log** 标签页中（与「终端」「IDEA 调试」并列），不占用编辑器标签页；点击活动栏的 Git Log 图标、执行 **IDEA Git: 打开 Git Log 面板** 或直接点开该标签页即可查看。多根工作区下，点开标签页会沿用上次查看的仓库；要切换仓库，点击活动栏图标或执行该命令。左侧分支树（HEAD / Local / Remote 与 ahead/behind）、中间提交列表 + 自研 lane 布局提交图谱、右侧文件变更树；点击文件打开代码对比，支持跨文件连续导航。将 `gitJetLog.openInPanel` 设为 `false` 可改回在编辑器标签页中打开。
- **提交检索**：提交列表标题栏提供检索框，可按**提交信息**或**提交人**检索当前分支。检索由 git 遍历整条历史完成，不受已加载分页的限制；按字面量匹配（检索词里的 `(`、`[`、`*` 不会被当成正则），ASCII 字母忽略大小写，命中片段高亮，检索词只出现在提交正文或提交人邮箱时行内标注「正文」/「邮箱」。输入停顿 300ms 后自动检索，回车立即检索，Esc 或 × 清空后恢复完整历史；切换分支、页面切走再切回后检索条件保留，从 Blame 定位到被检索过滤掉的提交时自动清除检索。检索走独立的 git 通道，不阻塞文件树、diff 等其它读取，被新请求取代的检索会被取消。
- **低资源设计**：Webview 单例、`retainContextWhenHidden: false`（切到别的标签页即释放页面内存，切回自动恢复）、虚拟滚动、纯 `git` CLI 子进程、`--max-count` 分页、命令串行队列、`.git` watcher 防抖、不可见时不刷新。
- **Git Blame**：在代码区或行号右键开启/关闭，行首显示日期与作者并按日期着色；点击注释或悬浮链接联动 Git Log 高亮提交与文件，未保存修改显示为「尚未提交」。
- **Commit 工具窗口**：活动栏 **Git Commit** 视图复刻 IDEA Commit 面板：勾选文件变更、提交消息历史、Amend、Commit and Push、回滚、Stash、按目录分组、双击打开 diff 或源文件。
- **IDEA 风格代码对比**：Git Log / Commit 默认打开 Monaco 只读双栏页面，两侧代码连续显示，通过中间曲线连接带标识新增、删除与修改区域。支持同步滚动、忽略空白、搜索 / 选择 / 复制、`F7` / `Shift+F7` 逐块及跨文件导航；沿用文件 / 语言级编辑器字体、字号和界面主题，支持深浅色及高对比度。工作区一侧包含未保存修改，刷新与切走再返回时保留位置；跨文件时分别定位到首处 / 末处更改。点击 **原生对比** 可使用 VS Code 原生 Diff 编辑文件，其后连续导航保持原生模式，也可设置 `gitJetLog.diffView` 为 `native`。IDEA 页面使用 Monaco 内置语法高亮，不继承 VS Code 语言扩展的语义高亮、诊断和完整主题配色。单侧文本预览上限为 1.5 MB，二进制或超限文件提供原生对比入口。
- 分支操作、fetch / pull / push（写操作前确认）、refs 变化自动刷新、持久化提交草稿。

## 快捷键

| 操作 | macOS | Windows / Linux |
| --- | --- | --- |
| 编译项目 | `⌘F9` | `Ctrl+F9` |
| 运行所选配置 | `⌘⌥R` | `Ctrl+Alt+R` |
| 调试所选配置 | `⌘⌥F9` | `Ctrl+Alt+D` |
| 停止 / 终止进程 | `⌘F2` | `Ctrl+F2` |
| 复制引用 | `⌥⌘⇧C` | `Ctrl+Alt+Shift+C` |
| 检索接口路由 | `⌥⌘⇧F` | `Ctrl+Alt+Shift+F` |
| 跳转到关联目标（实现 / MyBatis / 事件） | `⌥⌘⇧B` | `Ctrl+Alt+Shift+B` |
| 上一个 / 下一个更改（diff 内） | `⇧F7` / `F7`、`⇧⌥F5` / `⌥F5` | 同左 |
| 跳转到源文件（diff 内） | `F4` | `F4` |

## 配置项

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `starttool.autoDiscover` | `true` | 自动识别项目启动入口 |
| `starttool.gutterIcons` | `true` | 显示入口 CodeLens |
| `starttool.navigationGutterIcons` | `true` | 在行号槽显示实现类/重写、MyBatis/iBatis 和事件监听图标及悬浮跳转 |
| `starttool.navigationInlayHints` | `true` | 在行尾显示内联关联提示（如「1 个实现」「→ MyBatis XML」「2 个事件监听」） |
| `starttool.navigationCodeLens` | `false` | 在关联行上方额外显示可直接单击跳转的 CodeLens |
| `starttool.routeCodeLens.enabled` | `true` | 在 Web 接口路由注册行上方显示一键复制完整路由的 CodeLens 按钮 |
| `starttool.routeCodeLens.copyFormat` | `"path"` | 路由复制格式：`path`（仅完整路径）或 `methodAndPath`（方法 + 完整路径） |
| `starttool.python` | `"python3"` | 运行 Python 使用的解释器路径 |
| `starttool.toolchainPaths` | `{}` | 全局自定义工具链路径 |
| `starttool.routeSearch.maxFiles` | `20000` | 路由检索最多索引的文件数 |
| `starttool.routeSearch.maxResults` | `200` | 路由检索最多显示的结果数 |
| `starttool.routeSearch.jarConstants.enabled` | `true` | 常量定义在 jar 依赖中时，自动扫描本机 Maven / Gradle 仓库解析常量值 |
| `starttool.routeSearch.jarConstants.repositories` | `[]` | 额外的 jar 仓库根目录或单个 jar 文件（默认自动发现 Maven 本地仓库与 Gradle 缓存） |
| `gitJetLog.pageSize` | `200` | Git Log 每次加载提交数 |
| `gitJetLog.autoRefresh` | `true` | refs 变化自动刷新（页面可见时） |
| `gitJetLog.openInPanel` | `true` | 在底部面板的「Git Log」标签页中展示 Git Log |
| `gitJetLog.openInBelowGroup` | `true` | 仅在编辑器标签页中打开 Git Log 时生效：放入下方编辑器组形成上下分屏 |
| `gitJetLog.commitDoubleClickAction` | `diff` | Commit 视图双击文件动作 |
| `gitJetLog.diffView` | `idea` | IDEA 风格只读对比；`native` 使用原生可编辑对比 |
| `gitJetLog.reuseDiffTab` | `true` | 复用 IDEA 对比页面，或关闭之前打开的原生 diff 标签页；保留已固定和含未保存修改的标签页 |

## 安装

### 从 VSIX 安装

1. 在 GitHub Actions 的 `Release & Publish` 运行页下载 `.vsix` 产物，或在 GitHub Releases 下载对应版本的 `.vsix`。
2. VS Code 扩展页面 `…` → **从 VSIX 安装…**。

### 从 Marketplace 安装

在 VS Code 扩展市场搜索 **IDEA-tool-for-vscode**，或访问 [Marketplace 管理页](https://marketplace.visualstudio.com/manage/publishers/Moxiao)。

## 自动发布（GitHub Actions + Marketplace）

推送 `v*` 标签后，`.github/workflows/release.yml` 会自动执行类型检查、测试、打包 VSIX、创建 GitHub Release，并发布到 VS Code Marketplace：

```bash
npm version patch --no-git-tag-version   # 同步 package.json 与 package-lock.json 版本
git commit -am "chore: release v1.0.1"
git tag v1.0.1
git push origin main --follow-tags
```

流水线使用 **Marketplace Trusted Publishing（GitHub OIDC）** 发布，无需配置 `VSCE_PAT` 或其他 Secret。前置条件：

1. Marketplace 发布者页 **Trusted Publishing** 已创建并激活策略：Repository owner `HarryJLS`、Repository `IDEA-TOOL-FOR-VSCODE`、Workflow `release.yml`、Environment 留空。
2. `package.json` 的 `publisher` 与发布者 ID 一致（当前为 `Moxiao`）。
3. 工作流已包含 `permissions: id-token: write`（本仓库 `.github/workflows/release.yml` 已配置）。

也可以在 Actions 页面手动触发 `Release & Publish`（`workflow_dispatch`），使用当前 `package.json` 版本号重新发布。

## 开发与验证

```bash
npm ci
npm run check      # TypeScript 类型检查
npm run compile    # esbuild 打包扩展与 Git Webview
npm run compile:prod # 生产压缩构建（无 sourcemap）
npm test           # 启动/构建/Git 单元测试（tsx + node:test）
npm run test:host  # 扩展开发宿主冒烟测试
npm run package    # 生成 .vsix
```

目录结构与贡献约定见 [AGENTS.md](AGENTS.md)。
