# Changelog

## 1.0.22

### 新增

- **Commit 对比页支持 IDEA 风格的勾选式按代码块 / 按行提交**：对比页中间行号槽新增勾选框，左侧每个变更块一个复选框（整块包含 / 取消），右侧每个变更行一个复选框（逐行选择），默认全部勾选。勾选结果实时同步到 Git Commit 工具窗口的文件复选框：整文件全选、全不选与部分勾选（三态，并显示「部分」标记）保持一致；在 Commit 窗口勾选 / 取消文件也会同步回已打开的对比页。在 Commit 窗口点击 **Commit** / **Commit and Push** 时，按所选代码块、单行与整文件混合写入新提交，未勾选的本地修改与工作区内容完整保留，提交后自动刷新 Commit 视图与 Git Log。
- **增加 .NET（dotnet）构建支持**：识别 `.sln` / `.slnx` 解决方案与 `.csproj` / `.fsproj` / `.vbproj` 项目，解析目标框架、NuGet 包与项目引用，提供 restore / build / test / publish / clean 任务及自定义 `dotnet` 命令。

### 修正

- **修复 Commit 工具窗口按目录分组与勾选状态每次重新打开都需重新勾选**：按目录分组开关、取消勾选修改文件、勾选未跟踪文件与提交草稿按仓库持久化保存，重启窗口后自动恢复。
- **修复 IDEA 对比页滚动条偏红**：滚动条滑块与悬停 / 拖动状态改为从编辑器前景色推导中性半透明灰色，跟随深浅色与高对比度主题自适应。
- **修复升级后打开对比页一直停在「正在加载差异…」**：旧版对比页页面与更新后的脚本不匹配时不再抛出空引用错误导致整个 Diff 脚本初始化中断；安装或更新扩展后请重载 VS Code 窗口。

## 1.0.21

### 优化

- 精修 Git Log 三栏界面：分支分组新增双色展开/折叠文件夹、分支数量徽章与线性 SVG 分支图标，替换文字圆点与三角。
- 文件夹升级为细描边、半透明双色图标，统一左右树的行高、缩进、图标对齐、悬浮与选中态；收敛文件变更配色，优化工具栏层次、目录标题提示与高对比度主题。

## 1.0.20

### 修正

- **修复 IDEA 调试窗口在继续运行、单步跳过返回或调试结束后未清空旧栈帧与变量的问题**：
  - 完整跟踪 DAP `continue` / `next` / `stepIn` / `stepOut` / `restart` 请求与响应（兼容 Java Debug Adapter 等不额外发送 `continued` 事件的调试器），跳过断点或当前调用返回后自动清空线程、调用栈、变量、监视与求值结果并切回「运行中」状态
  - 同步监听 `onDidChangeActiveStackItem(undefined)`、线程退出事件与会话结束生命周期，程序结束后立即复位为「未调试」并清空面板残留
  - 工具栏「继续运行 / 暂停 / 单步」优先调用 VS Code 原生调试命令，保持编辑器当前执行行高亮、原生调用栈与 IDEA 调试面板状态完全同步

## 1.0.19

### 优化

- **全面美化 Git Log、IDEA 调试台与运行/调试配置三大界面**（融合 JetBrains New UI / Islands 风格，兼顾深浅色主题与半透明背景壁纸主题）：
  - **Git Log 面板**：统一三栏 `34px` 顶栏与精细 SVG 线性工具栏图标，升级一体化组合搜索框与当前分支胶囊；提交行高调整为 `28px` 并改用柔和半透明选中态与左侧 `3px` 强调条；精修分支/Tag 胶囊徽章、ahead/behind 计数胶囊、文件变更状态微徽章与 `1px` 视觉/`5px` 热区拖动分隔条
  - **IDEA 调试窗口**：工具栏标签升级为底部蓝色指示条样式，右上角状态改为带柔光环的状态胶囊；左右子栏等高对齐并增加「线程」标识与调用栈空态提示；未调试空态升级为居中毛玻璃卡片，精修表达式求值、监视与变量层级缩进样式
  - **IDEA 运行/调试配置**：右侧表单升级为最大宽度 `860px` 居中的磨砂卡片分区布局（标题栏、基本设置、环境变量、`.env` 与高级调试各自成卡），替换左侧列表操作为矢量 SVG 图标，升级渐变微高光语言徽章、底部带彩色图标操作栏与左侧红线强调错误提示卡

## 1.0.18

### 新增

- **IDEA 风格行号槽关联导航（实现类 / MyBatis & iBatis / 领域事件）**：
  - **实现类与方法重写双向跳转**（Java、Kotlin、TypeScript、Rust）：行号槽显示绿色 `I↓` / `O↓` 与蓝色 `I↑` / `O↑` 图标，支持多层传递继承与重载参数区分
  - **Java MyBatis 3 & iBatis 2 双向跳转**：支持 `<mapper namespace>` 与 `<sqlMap namespace>`、Java Mapper / DAO 方法（含父接口继承）与 XML 语句双向跳转，支持 `SqlMapClientTemplate` / `SqlMapClient` / `SqlSession` 字符串及常量拼接调用，以及 XML 内部 `<include refid>` / `resultMap` / `extends` / `parameterMap` 跳转（不含多余的 SQL 编译或校验功能）
  - **领域事件发布 ↔ 监听双向互跳**（Java、Kotlin）：支持 Spring `@EventListener` / `@TransactionalEventListener` / `ApplicationListener<E>`、Guava `@Subscribe`、CDI `@Observes`、`@EventHandler` 等监听方式及事件继承多态匹配，行号槽显示橙/紫闪电图标
  - 提供行尾内联提示（`starttool.navigationInlayHints`）、悬浮直跳链接、行号槽右键菜单 / `Cmd+Alt+Shift+B`（`Ctrl+Alt+Shift+B`）快捷键以及可选单击 CodeLens（`starttool.navigationCodeLens`）；`Cmd+F12` 仅补充 MyBatis/iBatis 与事件目标，避免与官方语言服务重复
- **Web 接口路由一键复制 CodeLens**：
  - 在 Java / Kotlin、Go、Python、Rust、TypeScript / JavaScript 的接口路由注册行上方显示 `$(copy)` CodeLens 按钮，左键单击即可复制完整接口路由（自动拼接类前缀、路由组、跨文件挂载与 `context-path` / `globalPrefix`）
  - 新增 `starttool.copyRoute` 命令及 `starttool.routeCodeLens.enabled` / `starttool.routeCodeLens.copyFormat`（`path` / `methodAndPath`）配置项

## 1.0.17

### 新增

- Diff 视图新增 **`F4` 跳转到源文件** 快捷键（`gitJetLog.diffJumpToSource`），复刻 IntelliJ IDEA 行为：
  - 同时支持 IDEA Diff 页面与原生 Diff 编辑器，并优先于 VS Code 全局搜索结果快捷键生效
  - 查看历史提交对比（两侧均为只读快照）时优先打开工作区里的实际可编辑源文件；光标在左侧旧版本时自动按差异映射到对应的新版本/工作区行号；若文件已在工作区删除则回退到对应只读快照

## 1.0.16

### 优化

- 进一步精修 IDEA 风格 Diff 视图的还原度与视觉细腻度：
  - **消除色块与边框边距断口**：整行装饰同步覆盖 Monaco 左边距（`marginClassName`），变更底色与 1px 上下发丝线从最左到最右零断点贯通
  - **一体化开放中脊与精准曲线**：去除中央连线桥的多余竖向边线，仅在代码与行号交界处保留极淡分隔线；曲线采用标准 0.5 水平切线与高精度渲染，支持悬停联动两侧行号色块、视野内原地选中不跳屏，并附带变更行数提示
  - **双外侧标尺同轴对齐**：左侧概览标尺统一使用 `scrollHeight` 坐标系并与右侧 3px 贴边概览标尺、圆角滚动条滑块视觉统一，不遮挡滚动条
  - **行内词级高亮与主题细节**：合并同行内仅隔空白的相邻变更词段避免碎片感；行号字号与代码基线 100% 对齐，空文件侧隐藏孤立行号 `1`；接入当前 VS Code 主题的缩进参考线、括号匹配与空白符配色，顶部版本条补齐语义图标与排版减号

## 1.0.15

### 修正

- IDEA 风格 Diff 视图在查看新增文件时不再整页空白、只显示一条 `fatal: path '...' exists on disk, but not in '<sha>'` 提示：该文件在对比的旧版本里不存在时，左侧按空内容处理，渲染成整文件新增
- 删除文件在对比的新版本里不存在时，右侧同样按空内容处理，渲染成整文件删除；工作区里已不存在的文件也按空内容处理
- 提交本身失效（被重写或清理）时仍保留读取失败提示，不会被误判为空内容
- 「原生对比」使用的快照内容保持同样语义：缺失的一侧显示为空，而不是一段 git 报错注释

## 1.0.14

### 优化

- 重新设计 IDEA 风格 Diff 视图，还原 IntelliJ IDEA 清新克制的视觉与布局：
  - **经典中置行号与外侧概览条布局**：左右两栏行号收拢至中央贝塞尔连线桥两侧并随代码同步虚拟滚动，移除中间干扰视线的左侧滚动条；最左与最右外缘各配备纤细的变更概览条（左侧支持点击与拖拽快速定位）
  - **柔和清新的 IDEA 差异配色**：深浅色主题自适应，删除块改用 IDEA 标志性的冷灰调、新增块为柔和翡翠绿、修改块为清爽钢蓝，保留语法高亮的清晰度与层次感
  - **无缝发丝边框与流畅贝塞尔连线**：每个变更块及 0 行插入/删除锚点均带有 1px 首尾发丝分隔线，穿过行号栏与中央开放式上下贝塞尔曲线无缝对接（去除竖向闭口粗线），点击连线块可直接跳转对应变更
  - **行内词级精细高亮**：在 Worker 中对修改块计算词级差异，精准高亮同一行内发生变化的标识符与片段，并支持「忽略空白」模式
  - **精简工具栏与版本标题条**：文件名分目录/基名层次展示，新增 `+N / -M` 变更行统计胶囊，版本标签以轻量化徽章呈现

## 1.0.13

### 修正

- 回滚 1.0.12 的改动：恢复 IDEA 风格 Diff 右侧概览标尺上的红 / 绿 / 蓝改动标记

## 1.0.12

### 修正

- IDEA 风格 Diff 不再在右侧概览标尺上绘制红 / 绿 / 蓝改动标记：整段改动时这些标记会连成一条纯色竖条盖住滚动条，右侧恢复为主题原生的滚动条样式；改动位置仍由行内高亮与行号旁的标记表达

## 1.0.11

### 修正

- IDEA 风格 Diff 的代码配色改为跟随 VS Code 当前主题：扩展读取 `workbench.colorTheme` 对应的主题文件（含 `include` 链），把 TextMate scope 规则映射成 Monaco token 规则后下发页面；此前页面只取用了主题的界面颜色（背景、行号、选区），语法高亮沿用 Monaco 内置的 `vs` / `vs-dark` 配色，与用户主题不一致。切换主题时已打开的差异页面同步更新；读取失败时回退到内置配色，不影响 Diff 展示

## 1.0.10

### 性能

- 接口路由检索：消除 JVM / Rust 解析器的 O(N²) 后缀切片，注释剥离改为分块处理，常量按 key 惰性解析；路由结果缓存、文件增量刷新，修正文件监听重排时 QuickPick 忙碌态的竞争
- Git 子系统：Blame 改用紧凑 `--porcelain` 并按 SHA 缓存；分支装饰使用有界 LRU，多仓库共享监听并支持 AbortSignal 取消；GitContentProvider 增加字节预算 LRU 与并发读取去重；Myers diff 行 ID 驻留；仓库发现与回滚文件删除并行化；Commit 页面销毁时暂停监听
- Webview 与 UI：修正 Git Log 虚拟列表的 DOM 复用；DebugPanel 控制台日志与状态刷新解耦（pendingBatch / 字节上限、Console 标签页惰性渲染）；BuildView 改为轻量状态更新；ConfigPanel 关闭 `retainContextWhenHidden` 并去除重复的状态 / 工具链渲染；RunWidget 与 ConfigPanel 菜单惰性渲染
- 启动与工具链：推迟启动自动发现；大 `workspace.xml` 中切片读取 RunManager；工具链路径缺失时快速失败；先读 `JAVA_HOME` / release 再启动 java；Rust / Homebrew / SDK 探测并行并带负结果缓存；优化 discovery / copyReference / buildModel 热循环

### 测试

- 新增工具链兼容与性能测试（`test/ideaCompatAndPerf.test.ts`），以及路由检索、Git 读取、Blame、虚拟列表等优化项的回归测试（`tests/optimization.test.cjs`）

## 1.0.9

### 新增

- Git Log / Commit 新增默认的 IDEA 风格只读 Diff：Monaco 双栏连续代码、中间差异连接带、新增 / 删除 / 修改高亮、同步滚动、忽略空白、搜索复制与 `F7` / `Shift+F7` 跨文件导航
- 新增 `gitJetLog.diffView`（`idea` / `native`），页面提供原生对比与打开源文件入口；工作区版本包含未保存修改，二进制和超过 1.5 MB 的文件提示使用原生对比

### 修正

- 修正 EOF 新增 / 删除处反复跳到同一更改、跨文件先显示首处再跳末处、旧定位指令影响新文件的问题；连续边界请求串行处理，Git Log 与 Commit 按来源导航
- 刷新未保存修改时复用编辑器模型、保留位置，输入防抖并取消过期读取；隐藏期间只标记变化，恢复页面不再重复首尾定位
- 从 IDEA 页面切到原生对比后，跨文件导航保持原生模式；原生快照与打开当前侧统一正确解码中文、空格和字面百分号文件名
- 编辑器设置尊重文件 / 语言覆盖，补齐浅色高对比主题；修正并发快照缓存计数和关闭期间的 Worker 生命周期
- 固定使用 DOMPurify 3.5.0，并在打包时替换 Monaco 内置旧副本，消除新增运行资源的依赖安全告警
- 修正 VS Code 1.95 下接口路由检索的排除 glob 不兼容：默认目录与用户配置的分组排除规则展开后合并，避免文件搜索报错

### 性能与测试

- 差异计算使用本地 Worker，连接带只绘制可见变更，滚动映射使用二分查找；复用页面、限制快照缓存、恢复滚动位置，隐藏时释放 Monaco 和 Worker
- 新增精确空范围 / EOF、混合编辑重建、连续行滚动映射、可见变更裁剪、仓库隔离、并发取消、原生模式保持、特殊路径、未保存刷新及设置覆盖测试；宿主测试验证打包后的 Monaco / Worker、EOF 导航、位置恢复、未保存刷新和旧指令过滤

## 1.0.8

### 新增

- Git Log 提交列表支持检索：标题栏新增检索框，可按提交信息或提交人检索当前分支。检索由 git 遍历整条历史完成，不受已加载分页的限制，按字面量匹配并对 ASCII 字母忽略大小写，命中片段高亮；检索词只出现在提交正文或提交人邮箱时，行内标注「正文」/「邮箱」。输入停顿后自动检索，回车立即检索，Esc 或 × 清空后恢复完整历史。检索条件在切换分支、页面切走再切回后保留；从 Blame 定位到被检索过滤掉的提交时自动清除检索

### 修正

- 检索与切换分支并发时不再吞掉用户操作：检索在途时切分支，新分支沿用刚提交的检索条件；切分支在途时提交检索，检索落到新分支上
- 检索条件存在时切换分支，加载期间不再误显示「没有匹配的提交」
- `commits` 消息漏带 `filter` 字段时不再抛异常（按不检索处理），手工验证夹具 `tests/webviewFixture.cjs` 已同步
- 检索加载失败后可以用同一检索词重试，不再出现「检索框写着新词、列表是旧结果、怎么按都没反应」；仓库没有任何提交时提交检索会得到明确提示
- 检索走独立的 git 通道，不再阻塞文件树、diff 快照、分支列表的读取；被新请求取代的检索会终止其 git 子进程
- 高亮与命中位置判定只折叠 ASCII 字母的大小写，与 git 检索的口径一致

### 测试

- 新增提交检索的单元测试（`tests/logFilter.test.cjs`）：检索条件规整与比较、`git log` 检索参数、高亮转义、命中位置标记，以及在真实仓库中验证检索结果上的分页游标
- 底部面板 Git Log 测试补充检索相关流程：按条件重新加载、切分支与页面重建后保留条件、检索结果翻页、过期翻页作废、定位提交时清除检索、检索与切分支的两种并发时序、取消信号与独立通道、加载失败后的回退
- `tests/optimization.test.cjs` 新增 `GitCliService` 的取消（排队中取消、运行中取消）与检索通道独立性测试

## 1.0.7

### 新增

- 新增 **接口路由检索**（`starttool.searchRoutes`）：`⌥⌘⇧F` / `Ctrl+Alt+Shift+F` 打开检索窗口，`⌘⇧F` / `Ctrl+Shift+F` 保持原生字符串搜索；支持组合分散声明的路由前缀、完整 URL、请求方法、具体路径参数、控制器 / 处理函数名，并可跳转声明行、复制完整路由
- 支持 Java / Kotlin、Go、Rust、Python、TypeScript / JavaScript 常见 Web 框架的静态路由；补齐 Fastify 泛型调用、FastAPI 配置常量与多层 include_router、Axum 跨文件 nest 等解析
- 路由索引按需加载，支持多根工作区、未保存修改、文件变化刷新、解析缓存与搜索排除规则；新增 `starttool.routeSearch.maxFiles` / `maxResults` 配置与索引上限提示

### 测试

- 新增路由解析 / 匹配、索引缓存 / 取消 / 工作区隔离与搜索命令回归测试；扩展宿主测试补充完整 URL 路由跳转和未保存修改检索

### 修正

- 路由检索改用 `⌥⌘⇧F` / `Ctrl+Alt+Shift+F`，保留原生字符串搜索及选中所有匹配项的快捷键
- 修正同一路由多前缀挂载、嵌套本地路由与命名导出别名解析；同一工作区内同名常量和父类按来源与导入关系解析，无法确定的表达式不再产生错误的部分路径
- 排除 HTTP 客户端调用与字符串中的示例路由，保留可选路径参数和后续路径；修正 Flask 注册前缀覆盖蓝图默认前缀的规则
- 文件变更时主动失效对应缓存，避免相同时间戳 / 文件大小导致结果过期；排除构建目录与工作区外文档触发的刷新，索引更新期间禁止跳转旧结果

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
