# IDEA Git Workbench 现状梳理（2026-12-15）

## 1. 工作区与仓库状态

原工作目录 `<workspace>\idea-git-workbench` 已迁移至 `<workspace-2>\idea-git-workbench`，并已完成 Git 仓库初始化（`main` 分支）与首次开源发布提交（`9abc536`）。

已完成项：
- 从 `idea-git-1.1.0.vsix` 完整还原纯 CommonJS JavaScript 源码（零运行时依赖）至 `src/`，并通过 `scripts/build.js` 同步输出至 `out/`。
- 补齐开发与构建脚本：`scripts/build.js`、`scripts/make-sample.js`、`scripts/package-vsix.py`，并可通过 `npm run package` 正常输出 `dist/idea-git-1.1.0.vsix`（已从 `.vscodeignore` 排除 `sample/**`，避免重复构建）。
- 补齐基础测试套件：`test/smoke.test.js`（清单、双语 NLS 与构建产物冒烟）与 `test/parsers.test.js`（解析器与缓存单测），`npm test` 全部 11 项通过。
- 统一 `README.md` 版本文案至 `v1.1.0`，并将 `sample/`、`__pycache__/`、`*.pyc` 加入 `.gitignore`。
- 完成一轮代码健壮性与安全优化：`smartCheckout` 避免干净工作区误 pop 旧 stash、`Repo.refresh` 合并并发参数与 500 条上限缓存淘汰、AI 接口 25 秒超时保护、Webview DOM 转义防 XSS、Blame/LogPanel 异步竞态防护、状态栏命令重置等。
- 归档调研与改造记录到 `docs/idea-git-plan.md` 与本文件 `STATUS.md`。

## 2. 版本演进脉络

| 阶段 | 版本 | 关键变化 |
| --- | --- | --- |
| 早期迭代（11 月） | `0.1.0` – `0.8.0` | TypeScript 架构；搭建双活动栏（Commit / Git）、四窗格 Git Log、Group By + Compact Directories、三态文件夹复选框、零 git 刷新性能模型 |
| 肌肉记忆 + UI 重做（12-01） | `0.9.0` | 修复死快捷键与多仓库错仓、远程/标签/Smart Checkout、Branches/VCS/Push 弹窗、Amend 回填、IDEA New UI 视觉与 SVG 图标 |
| 完整功能重构（12-02，**当前代码**） | `1.1.0` | 转为纯 JS 零依赖架构；新增多 Changelist、块级部分提交（Hunk Dialog）、独立 Push/Rebase 对话框、Before-Commit 检查、AI 生成提交信息、双语 i18n、Worktrees、补丁导入导出 |
| 仓库整理与健壮性加固（12-09） | `1.1.0` | 初始化 Git 仓库、补齐构建/打包/单测脚本、修复竞态/XSS/缓存/超时/Smart Checkout 等 10 处问题 |

## 3. 当前代码结构与规模（v1.1.12）

- **命令数**：128 个 `ideaGit.*` 命令
- **快捷键**：14 组 IDEA 快捷键（受 `ideaGit.useIdeaKeybindings` 控制）
- **设置项**：29 个 `ideaGit.*` 配置（含 `ideaGit.ai.*` 5 项）
- **国际化**：英文 `package.nls.json`（168 键）+ 中文 `package.nls.zh-cn.json`（168 键）+ `src/i18n.js`（310 键，中英齐备，`src/` 内无硬编码中文）
- **自动化测试**：18 个 `test/*.test.js`，共 221 项通过（`npm test`）

| 模块 | 文件 | 职责 |
| --- | --- | --- |
| 入口与上下文 | `src/extension.js`, `src/context.js`, `src/commands.js`, `src/util.js`, `src/i18n.js` | 激活装配、多仓库扫描、128 个命令注册、中英文切换 |
| Git 核心层 | `src/git/cli.js`, `repo.js`, `actions.js`, `parsers.js`, `rebaseTodo.js` | 直连系统 `git` CLI、状态/日志/引用/Blame 解析、写操作（Smart Checkout、Rollback、Changelist/Staging 提交、Rebase 等） |
| Commit 工具窗 | `src/views/commitPanel.js` | 多 Changelist、Group By / Compact Directories、Amend、Before-Commit 检查、草稿持久化、AI 提交信息入口 |
| Git 工具窗与树视图 | `src/views/branches.js`, `src/views/shelf.js`, `src/views/logView.js` | Branches 树（收藏/可更新/Worktrees）、Shelf 树（补丁导入导出）、侧栏紧凑版 Git Log |
| 独立 UI 与编辑器增强 | `src/ui/logPanel.js`, `pushDialog.js`, `rebaseDialog.js`, `hunkDialog.js`, `blame.js`, `blobProvider.js`, `decorations.js`, `statusBar.js` | 四窗格 Git Log 标签页、Push Commits 窗口、可视化 Interactive Rebase 窗口、块级 Partial Commit 窗口、Blame (`-w -M -C`)、状态栏分支挂件 |
| AI 能力 | `src/ai/commitMessage.js` | 根据改动 diff 调用 OpenAI 兼容接口（带超时保护）/ IDE LM / 本地启发式生成提交信息 |
| 构建与测试 | `scripts/build.js`, `scripts/run-tests.js`, `scripts/no-symlinks.js`, `scripts/make-dist.js`, `make-sample.js`, `package-vsix.py`, `test/*.test.js` | `src/` → `out/` 构建、跨平台测试入口（显式枚举测试文件）、无符号链接回归态、VSIX 打包与自动化测试（含去敏与 i18n 护栏） |

## 4. v1.1.0 IDEA Parity 改造

- P0 完成：原生 Git 子菜单与七组命令、底部多仓聚合 Log、路径安全 Log Tab、分支筛选器、结构化选区历史、parents 泳道计算。
- P1 完成：Commit/Shelf 双 Tab、`.git/idea-shelf/` 补丁存储、节点上下文菜单、键盘与预览 Diff、Popover 防溢出、原生诊断检查。
- P2 完成：Compare with Current / Compare Versions 专用视图与 Swap Branches、单文件 Revert Selected Changes、Blame Age/Author Heatmap 与 -w/-M/-C、原生 Merge Editor 与逐文件 Yours/Theirs。
- Log 回归：恢复历史编辑、Squash/Rebase、Reset、文件 Cherry-Pick/Get/History、复制路径、详情双时间与键盘导航。
- `test/workbench.test.js`、`test/review.test.js`、`test/p2.test.js`、`test/blame.test.js`、`test/round4.test.js`、`test/round5.test.js`、`test/round6.test.js`、`test/perf.test.js`、`test/perfExtension.test.js`、`test/v112fix.test.js`、`test/v112ui.test.js`、`test/timeout.test.js` 覆盖清单、双语键集一致性（含运行时 `src/i18n.js` 词典取值）、命令注册集合、多仓模型、目录树、提交图、对比模型与面板渲染、Shelf 存储、选区历史解析、Blame 参数与热力分档、冲突合并流程、日志分页（loadMore/hasMore）与删除态搁置、并发限流与刷新范围、Git 超时分级与引用指纹、`scripts/run-tests.js` 跨平台测试入口、去敏护栏与 i18n 护栏；当前共 221 项。

## 5. v1.1.2 多仓性能记录（2026-12-15）

- 并发与刷新范围：`refreshAll` 走并发池（`ideaGit.refreshConcurrency`，默认 4）；保存文件只刷新所属仓库并跳过 refs/stash；后台轮询 50 秒且只读状态，切窗口只做轻量刷新。
- 事件与重绘：仓库按状态签名决定是否广播 `change`，界面刷新按 180ms 合帧，N 个仓库不再触发 N 次全量重绘。
- Log 数据：`SidebarLogViewProvider` 不可见时只置 dirty，可见时补拉；翻页改为按 `skip` 增量追加，`hasMore` 由剩余缓冲推导。
- 引用指纹：`refsStamp` 覆盖 HEAD、packed-refs、stash 与 `commonDir/refs` 下的 loose refs（含 worktree 的 commondir），新建/删除/移动分支都会触发重新读取。
- 作者与 Blame：`getAuthors` 改用 `git shortlog -sne --all` 并按 HEAD 缓存；单行 blame 去掉 `-C` 并按（文件、行、HEAD）缓存；超过 5000 行的大文件跳过自动行内 blame（用编辑器已知的行数判断，不再整文件读盘）。
- 超时保护：`runGit` 读命令 30 秒、慢读（blame/log/shortlog/diff）2 分钟、写命令 5 分钟、网络传输 30 分钟，超时以 `ETIMEDOUT` 结束并复位刷新状态。
- 扫描上限：`ideaGit.maxRepos` 默认 64 可配置，`SKIP_DIRS` 补齐 .gradle、vendor、bin、obj、.next、coverage 等重目录。
- 界面与缺陷：Log 三栏响应式、顶栏按钮不再被挤出视口、`.r-hdr` 补 flex；弹层 placeholder 按场景；分支菜单补分支名；Today/Yesterday 本地化；关闭标注清热力图；DAG 泳道不再覆写主干轨；Windows decorations 盘符大小写归一化；Push 弹窗逐仓容错。
- 验证：`npm test` 139 项全量通过（含 `core.autocrlf=true/false` 干净检出），`npm run build` 通过；VSIX 打包并解包确认包含 `extension/package.nls.zh-cn.json`（en/zh 各 167 键）。

## 6. v1.1.4 深层仓库发现与多仓辨识记录（2026-12-16）

- 扫描：默认 `scanSubfolders=3`，设置 schema 与代码上限统一为 6；按工作区根为第 1 层的口径发现第 4 层仓库。`scanNestedRepos` 默认开启，关闭时保留命中仓库不继续下钻的旧行为。
- 预算与自适应：全量及按需扫描各使用 20000 目录 / 3 秒预算，截断写输出通道；`ensureRepoForFile` 对未归属目录加深扫描，按目录去重、注册并触发 UI 刷新，归属仍取最长仓库根。
- 显示与配色：`Repo.name` 不变，新增 `displayName/rootColor`；同名仓库逐级加长路径、跨工作区用绝对路径兜底；独立 16 色 root 调色板按全体规范 root 排序后贪心分配，超出后按 hash 生成 HSL 并去重，避免撞色与死循环。Log 与 Commit 的色条/色点提供完整 root tooltip。
- 验证：`npm test` 170 项通过（普通及 `core.autocrlf=true` 各一次）；在一棵真实的多层工作区（14 个仓库、含 3 组同名）上断言全部被发现、14 色互异，扫描约 0.7 秒；22500 目录合成树在约 3.00 秒触顶。新增用例覆盖深度、嵌套开关、预算（含按需扫描的预算与单条截断日志）、按需注册、归属、同名、跨工作区与 17/20 个仓库的配色；另有护栏覆盖大小写不敏感文件系统上的重复登记、打开文件不等待按需扫描、扫描不逐目录解析真实路径、颜色绑定路径而非名字、动态登记后仍有展示名与颜色、root 调色板与泳道板零重叠。VSIX 39 files、无 `test/`、en/zh nls 各 168 键且键集一致。

## 6.1. v1.1.5 多仓列表与响应性修复记录（2026-12-16）

- v1.1.4 发布后，第三路独立复审报出两个阻断项，均已修复并补上护栏：
  - **同一仓库在列表里出现两次**：扫描发现的仓库原先以 raw realpath 入 `seen`，动态登记的仓库以 win32 小写化的归一化键入 `_dynamicRoots`，两者键不一致导致重复登记。现改为全链路同源归一化键，遍历去重改用不碰文件系统的词法键。
  - **打开文件卡住扩展宿主约 4.4 秒并刷 65 行日志**：去掉逐目录真实路径解析（owner 慢盘实测启动扫描 1434ms → ~720ms）、按需扫描改为后台分片执行（每 10 个目录让出事件循环，`ensureRepoForFile` 156ms 返回）、截断日志整轮一条；触发点收窄为"文件不在已知仓库内才扫"，新发现仓库时改为扫其父目录找同级仓库。
- **第三路独立复审在 v1.1.4 发布后报出 B3（本次一并修复）**：收窄后的触发条件把「文件在任一已知仓库内」当作「不需要再扫描」，导致文件其实属于一个更内层、但尚未被发现的仓库时被归到外层仓库，违背 v1.1.4 承诺的「最内层仓库优先」。修法是在提前返回外层仓库前，用纯文件系统的 `resolveGitDir` 沿目录向上探测最近的 `.git`（不 spawn git、不做全量扫描），若命中未登记的内层仓库则登记它并归文件给它。
- **第三路复审补充的探针开销与边界（本次一并修）**：嵌套探测每层一次 `fs.statSync`，owner 慢盘 `/mnt/d` 上单次约 10–17ms，重复打开文件会累积；现改为按目录缓存探测结果（30 秒 TTL、上限 256 项），实测重复探测从 158ms 降到 0ms。同时补上探针的边界约束：只报告**嵌套在**已知仓库内的仓库，遇到已登记的仓库即停止，且当已知仓库不在路径祖先链上时直接返回（此前会越界报告无关的相邻仓库）。
- 验证：`npm test` 183 项通过（CI 实跑 183/183），`npm run build` 通过；VSIX 39 files / 141.09 KB / 144474 bytes，包内无 `test/`、en/zh nls 各 168 键且键集一致。owner 真实目录 `<workspace>` 上多仓列表与响应性专项复核全过。
- 本节只记录 **v1.1.5 实际发布的内容**（commit `40bbabf`，tag `v1.1.5`，Marketplace 已 validated）。后续补的扫描提速与新增护栏落在 v1.1.6，见 6.2。

## 6.2. v1.1.6 右键单文件独占提交与扫描提速记录（2026-12-16）

- owner 拍板（条目 #11）：右键单个文件 "Commit File…" 改为**独占勾选**，与 IDEA 原生语义一致 —— 其余已勾选的文件被清掉，只提交这一个文件。v1.1.5 及以前是"加进来但不排他"，其余勾选的文件会一起提交，属于行为变更，因此在 CHANGELOG 里单列 breaking 说明。
- 实现（`src/views/commitPanel.js`）：webview 收到 `focusFiles` 消息时先清空 `state.checked` 再只勾目标文件；`focusFilesForCommit(files, options)` 增加 `exclusive` 开关，默认独占，调用方显式传 `exclusive: false` 可以退回旧行为。
- 护栏：4 条回归用例（`test/review.test.js`），并做变异验证 —— ① 移除独占清空 → 2 条用例失败 ✅ 捕获；② 把独占标志固定为 true（去掉 opts-out）→ 1 条用例失败 ✅ 捕获；③ 把清空挪到勾选之后 → 1 条用例失败 ✅ 捕获；④ 把清空条件取反 → 1 条用例失败 ✅ 捕获。
- **补这条护栏时发现先前的 opt-out 用例是空过的（本次一并修）**：先前记的"去掉 opts-out 会被捕获"**不成立** —— 那条用例只是断言 webview 脚本源码里含有 `msg.exclusive !== false` 这段文本，而扩展侧把 `exclusive` 标志固定为 true 根本不碰这段文本，所以打不掉。现改为**通过 provider 实际调用** `focusFilesForCommit(files, { exclusive: false })` 并断言发出去的 `focusFiles` 消息里 `exclusive === false`；同时给 webview 侧补上"先清空、后勾选"的顺序断言（清空挪到勾选之后会把刚勾上的文件也清掉）。
- **按需扫描只对真仓库目录做真实路径解析（`45c194e`）**：按需扫描虽然不再在扫描函数里直接调 `realpathSync`，但归一化键 `normalizeRoot` 内部仍会对**每个目录**做一次真实路径解析 —— 开销只是从扫描函数挪进了归一化函数。追踪调用栈确认：40 个目录产生 82 次 realpath。现改为只对真正判定为仓库的目录做归一化，realpath 调用从 91 次降到 10 次（其中 9 次是 Node 模块加载），慢盘 `/mnt/d` 上纯扫描耗时 **3081ms → 1133ms（约 2.7 倍）**。语义等价性已单独验证：已知仓库不会被重复登记、深层仓库仍能发现。
- **补护栏时发现新写的用例本身是空过的（`d13425a`）**：截断日志"整轮一条"的用例只造了 40 个目录，根本撞不上 20000 目录 / 3 秒的预算，断言 `<= 1` 在没有截断时恒过 —— 变异矩阵里"截断日志按目录各写一条"这一项因此打不掉。现改为用可控时钟把扫描预算真正逼到上限，断言条数**恰好等于 1**（原来只断言"存在"）；同时给 v1.1.4 的预算用例补上同样的"恰好一条"断言。同批补的另 4 条护栏：动态登记的仓库在下一次扫描后仍在列表（含大小写不敏感文件系统）、按需扫描不逐目录解析真实路径、_scanKey 在 win32 下小写化。
- **配色守卫不是冗余的（复审发现，纠正一处误判）**：矩阵里有一项变异"只去掉配色分配的死循环守卫"，先前被标成"等价变异、预期打不掉"。实测证明它并不等价 —— 分配顺序是先 `while` 找空闲色、再判断 `usedColors.size < 16` 是否改用 HSL 兜底。第 17 个仓库进来时 16 个调色板色已全部用完，`while` 会在判定"该走 HSL 分支"之前就永远转下去，整个扩展宿主死循环。当前代码的守卫把循环限制在一圈之内，因此这一项**必须保留**，对应用例（17 个同名仓库不挂死）会把它打掉。
- **纠正一处对已发布 v1.1.4 的误判（先前结论作废，已发出去的 v1.1.5 发布说明里说法不准）**：先前记录的"v1.1.4 在 owner 目录上 8/8 轮被 3 秒预算截断、最少只看到 3 个仓库"是在变异矩阵占满 CPU 的同时测的，**机器空载时复现不了**：空载下 v1.1.4（856dab1）同样稳定找到 14 个仓库、1612–2635ms、零截断；v1.1.5 是 694–1197ms。真实差异是**速度约 2 倍**，以及在机器繁忙时 v1.1.4 会顶到 3 秒预算边缘（24 个占满 CPU 时 2839–3396ms）而 v1.1.5 仍有约 2 倍余量（1093–2524ms）。也就是说 v1.1.4 **确实解决了 owner 报的"看不到第三层仓库"**（深度上限 3 → 6、默认 3 就是 v1.1.4 做的），v1.1.5 是把列表重复、打开文件卡 4.4 秒、嵌套文件归属和扫描速度一并修掉，不是"才真正修好深度"。**发布说明的口径要注意**（第三路复审专门提过）：v1.1.4 和 v1.1.6 一样有 3 秒硬预算，所以准确说法是"**空载下每一轮都是 14/14、零截断**"（v1.1.4 实测 30/30 轮、v1.1.6 23/23 轮），**不是"v1.1.4 永不截断"** —— 复审在一次接近空载的轮次里就测到过 3522ms 那一轮截成了 13 个仓。机器繁忙时 v1.1.4 有 5/10 轮会掉到 13，v1.1.6 是 0/10。
- **Windows 上跑不了测试的两个原因（本次一并修）**：部署监控在 owner 的 Windows 机器上复测发现 9 项失败。① **8 项是 EPERM symlink** —— Windows 没开开发者模式时 `fs.symlinkSync` 直接报错，依赖符号链接的用例全部挂掉；现改为用一个 `makeSymlink` 助手，建不出链接时用 `t.skip()` 跳过该用例而不是判失败。② **第 9 项是 `test/v112ui.test.js` 的路径归一化** —— 先前被当成"用例自身写错"，实际是**实现没尊重 platform 参数**：`normalizeDecorationPath` 只特判了 `win32`，其余一律用宿主机的 `path`，所以在 Windows 上传 `linux` 会走 `path.win32` 拿到盘符路径。现改为 `win32 → path.win32`、`linux → path.posix`、其余用宿主 `path`（在 Linux 上 `path` 本就是 `path.posix`，生产行为不变），用例本身是对的、不用改。
- **owner 的 Windows 上还有第三处失败，是历史遗留（本次一并修）**：部署监控拿 v1.1.6 的 bundle 在 owner 机器上跑，193 项里 185 通过 / 1 失败 / 7 跳过；失败的是 `test/review.test.js` 的「path normalization refreshes when a nonexistent path becomes a symlink」。这条断言拿 `normalizePathForComparison(link)` 和原始路径直接比大小写，而实现的**比较形态在 win32 上是刻意小写化的**（同文件另一条用例就断言 `normalizePathForComparison('C:\\Work\\My Repo', 'win32') === 'c:\\work\\my repo'`）—— 是断言没适配平台，不是实现错。查提交历史确认：该断言自 v1.1.1 起就在（`7323fe8`），v1.1.5 里一模一样，**不是本轮引入**；先前没被数进去，是因为当时 owner 机器上 symlink 建不出来、这条被整条跳过。现把期望值改成按平台小写化，并在 Linux 上用 `path.win32` 复算过实现侧输出与期望值**逐字相同**（`c:\users\<user>\appdata\local\temp\idea-path-1pzrnp\link`）。
- **`npm run package` 脚本的建目录方式（本次一并修，改了两次）**：vsce 的 `--out dist/` 在 `dist` 不存在时会写出一个**名为 `dist` 的文件**而不是 `dist/*.vsix`。第一版改法是 `mkdir -p dist && …`，独立复审指出两个问题：① `mkdir -p` 在 Windows 上 npm 默认用的 cmd.exe 里根本没有 `-p` 这个开关（owner 的机器正是 Windows）；② 上一个版本留下的那个**名为 `dist` 的文件**还在时，`mkdir -p` 直接失败、整个脚本中止。现改为 `node scripts/make-dist.js && …`：脚本先看 `dist` 是什么，不是目录就删掉，再建目录。已实测：干净克隆能打出包、有一个残留 `dist` 文件时也能打出包。
- **顺带补了一条能真正跑到"跳过"分支的办法（本次一并修）**：先前那 8 个符号链接用例的跳过逻辑，在 CI 里从没被执行过（CI 跑的是普通 `npm test`），所以"把跳过改成抛错"这种变异在普通测试里是看不见的。现加了 `npm run test:no-symlinks`（用 `scripts/no-symlinks.js` 让符号链接建不出来），187 通过 / 8 跳过 / 0 失败，owner 在 Windows 上也能跑。
- **预算用例其实一直在空跑，还把 /tmp 撑爆（本次一并修）**：那条名叫 `repository scanning has a directory budget` 的用例，触发的是**时间预算**而不是目录预算 —— 用例把时钟冻结后把 `Date.now()` 拨快 3001ms，而 `discoverRepos` 的 deadline 在拨钟之前就算好了（`deadline = Date.now() + 3000`，拨钟之后 `3001 >= 3000`），所以扫描在**第 1 个目录**就停了，后面 450×50 = 22500 个目录一个也没走到。实测日志为 `Repository scan stopped after visiting 1 directories or 3000ms`。等于说这条用例**既没覆盖到目录预算、又多占了 2.3 万个 inode** —— `/tmp` 是 tmpfs、inode 上限 104 万，连跑几轮加上被强杀进程留下的残骸就会 `ENOSPC`，`npm test` 会整轮红掉。现改为：用例改名为 `repository scanning stops at the time budget and reports truncation`；时钟改成**每次调用递增 1**（`Date.now = () => clock++`），deadline 仍在 3000 次调用后到达，扫描因此会真的走满 **3000 个目录**再停，目录树只需 40×100 = 4041 个（比原来少 5.7 倍）；"目录预算"由自适应扫描那条用例真正覆盖 —— 它用真实时钟在 **4001** 个目录处触顶，访问目录数也钉住。初始扫描自己的 20000 目录上限要单独覆盖就得造 20001 个目录，而它与自适应那条是同一行判断（`budget.visited > MAX_*_SCAN_DIRECTORIES`），已由后者覆盖。
- **"截断日志整轮一条"这条护栏原来是侥幸成立的（第三路复审指出，已修）**：上一条把访问目录数钉成 1 之后，"整轮一条"其实只在**扫描只访问了 1 个目录**时才成立 —— 扫描压根没走多远，任何"按目录打日志"的变异都打不出第二条，护栏等于没有。第三路复审实测确认了这一点：把截断日志改成"每访问一个目录打一条"这种字面变异，套件**看不见**。现改为让扫描真的走 3000 个目录再触顶（日志实测 `after visiting 3000 directories`，整轮仍然只有 1 条），并断言**访问目录数 > 1**（万一将来代码改动让场景退化，这条断言会响亮地失败，而不是让护栏悄悄失效）。前后对照实测：变异"每 1000 个目录打一条截断日志"，**旧用例打不掉（195/195 全过）、新用例能打掉**（用例失败）；变异"每访问一个目录打一条"，两种用例都能打掉。另有两种变异**故意不打掉**且属于合理：① 把日志从"循环结束后"挪到"预算耗尽的那一刻" —— 仍然只打一条、文案相同、用户看到的完全一样（等价变异）；② 不打任何截断日志 —— 这条**能**打掉。教训记下来：**写完用例要先确认它真能失败**，而且要确认它是在**有意义的场景**下失败。
- **独立复审（a868077 → 最终候选）提出的问题与处置**：
  - `normalizeDecorationPath` 的 platform 分派：确认生产行为零变化（生产只有 `src/extension.js` 一处构造、且不传 platform；Linux/macOS 上 `path` 就是 `path.posix`，复审用 11 组输入在 4 个 platform 上做新旧实现差分，0 差异）。**遗留**：`src/util.js:107/124` 的 `normalizePathForComparison` 与 `isSameOrChildPath` 仍是"只特判 win32"的旧写法，今天没人往里传 `linux` 所以无害，但同样的坑在那儿 —— 记入后续项。
  - **独占提交的 opt-out 在 webview 尚未加载时会丢**：`_pendingFocusFiles` 只存了文件、没存 options，回放时一律按独占处理。现已一并存下 options，两条路径语义一致。
  - **webview 侧护栏是源码文本断言且窗口刚好用满**（400 字符窗口里 `state.checked.add(id)` 在第 363 位，只剩 37 字符余量，再加注释就会误报）。现改为按大括号配对取出整个 focusFiles 处理块再做判断。
  - nls 护栏原来只比键集、不比数量，两个文件同时少一个键也发现不了；现把 168 这个数量也钉住。
  - README 里写死的 `1.1.1` 版本号（标题与三处 VSIX 文件名）已更新为 1.1.6 —— 每次发版要跟着改，记入后续清单。
  - 复审提出"CHANGELOG 里 v1.1.6 又把 v1.1.5 的修复写了一遍"：**这条不成立**。复审比对的是远端分支 `origin/feature/v1.1.5`（= c42f8dc），而**实际发布的 v1.1.5 是 tag `v1.1.5` = 40bbabf**，不含真实路径解析那一版（已用 `git merge-base --is-ancestor 45c194e v1.1.5^{}` 核过）。CHANGELOG 写法正确。
- 验证（全部在**从交付 bundle 克隆出的干净副本**上实测，不依赖开发工作树）：`npm test` 195 项通过（普通态；把工作树整体转成 CRLF 后一次 —— 195/195；`core.autocrlf=true` 检出一次 —— 195/195，但这一态因为 `.gitattributes` 钉了 `* text=auto eol=lf`，检出结果与普通态**逐字节相同**，等于没加覆盖；顺带说明 owner 的 Windows 检出也是 LF，不会踩 CRLF 的坑），`npm run build` 通过；`npm run test:no-symlinks`（模拟 Windows 无开发者模式、符号链接建不出来）187 通过 / 8 跳过 / 0 失败。VSIX 39 files / 141.29 KB / 144679 bytes，包内无 `test/`、`src/`、`scripts/`，version 1.1.6、en/zh nls 各 168 键且键集一致且无空值、128 条命令全部带 category 且全部 `ideaGit.` 前缀、`ideaGit.fileMenu` 25 条无 `when:false`。变异矩阵合计 **46 项 / 捕获 43 项**（扫描与配色 32 项 + 独占提交 4 项 + 本轮新增护栏 5 项 + 截断日志专项 5 项），未捕获 3 项："按需扫描每 1 个目录就让出一次事件循环"（只改分片粒度、只影响性能不影响正确性）、一项标注为对照组的无效变异（只加注释）、以及一项**等价变异**（把截断日志从"循环结束后"挪到"预算耗尽的那一刻"，仍然只打一条、文案相同、用户看到的完全一样）。前 41 项由独立复审在 `bfaeaab` 与 `8ee096c` 两个快照上各跑一遍，**两轮结论完全一致**（基线全绿、无 PATTERN-MISS、37 项 APPLIED）；截断日志那 5 项由我本人在最终候选上实测。owner 真实目录 `<workspace>` 上 12 项专项复核全过（14 仓 / 14 名唯一 / 14 色唯一、`ensureRepoForFile` 48ms 返回、深层文件归最内层仓、同级仓被带出来、截断日志整轮一条、配色可复现）、8 轮扫描稳定 14/14 仓且零截断（505–705ms）、B3 复现用例通过。

## 7. v1.1.3 健壮性收尾记录（2026-12-15）

- 并发上限运行时夹到 32：`src/extension.js` 的后台轮询与 `src/context.js` 的 `refreshAll` 都改成 `Math.min(32, Math.max(1, ...))`，设置里手填 1000 不再生效。
- 行内 Blame 指纹加 ctime：`_workspaceFingerprint` 返回 `mtimeMs:size:ctimeMs`，消掉 mtime 粒度为 1 秒的文件系统上"同秒同大小改写仍命中旧缓存"的残余边界。
- `isSafeRevision` 改为只拒 ASCII 空白与控制符（`/[ \t\n\r\v\f\x00-\x1f\x7f]/`），含 NBSP 的分支名不再被判不安全而静默退化成"全部提交"。
- 新增护栏：合帧 1 秒上限（连续事件下至少刷一次且不重复刷）、并发 clamp 到 32、指纹同秒同大小改写、Unicode 空白分支名照常传递。
- 验证：`npm test` 151 项全量通过（`core.autocrlf=true/false` 干净检出各一次），`npm run build` 通过；VSIX 打包 38 files、包内无 `test/`、en/zh nls 各 167 键键集一致。

## 8. v1.1.1 热修记录（2026-12-15）

- 仓库发现：`discoverRepos` 支持从工作区子目录向上登记父仓库，默认向下扫描深度提升到 2；新增幂等 `ensureRepoForFile`，资源管理器中的外部/深层文件可动态注册正确仓库。
- 路径归一化：优先使用真实路径，Windows 比较忽略盘符与目录大小写，并覆盖空格和中文路径场景。
- 菜单与本地化：恢复 4 个被 `when: "false"` 隐藏的 Git 子菜单项；所有命令统一 `%cmd.category%`，清理中英命令标题并保持 en/zh 键集一致。
- 底部面板联动：`panelLog` 进入命令服务，Log 刷新、搜索、筛选、清除筛选和按分支筛选会同步作用到侧栏与底部面板，两个视图使用独立筛选上下文键。
- 路径与路由：归一化仅用于去重和归属比较，`Repo.root` 与 Changelist/收藏持久化键保留词法路径（v1.1.1 真实根旧键仍可读）；仓内相对路径先按词法计算、越界时回退真实路径，仍越界则拒绝并提示。`ensureRepoForFile` 为异步 API，找不到仓库返回 `null`。
- 缺失仓库提示：工作区无仓库时提示"当前工作区没有 Git 仓库"，文件无归属时提示一次后终止（选区历史等此前静默或重复提示）；被动行内 Blame 保持静默以免混合工作区里每切一个文件弹一次，显式 Annotate 仍提示一次。
- 生命周期与菜单：动态仓库注册会发送 `activeRepoChanged`/`reposChanged`，删除后由扫描清理；失败探测短期去重。父菜单只要求文件资源，仓库条件下沉到子项，Clone 在无仓库时可达。
- Log 与 UI：两侧筛选和搜索始终同步，提示双语；作者下拉框以按钮为锚点，下方展开、空间不足时上翻，并避免横向溢出。
- Log 弹层：顶部坐标保留 4px 下限，超高弹层按视口收缩；日期与视图选项按钮停止冒泡，弹层不再被自身点击关闭。
- 验证：`npm test` 97 项全量通过（含 `core.autocrlf=true/false` 干净检出），`npm run build` 通过；VSIX 打包并解包确认包含 `extension/package.nls.zh-cn.json`。

## 9. 复核修复记录（第二轮）

- 修复 Log 面板内联脚本多余 `+` 与重复 `acquireVsCodeApi`，分栏拖拽与宽度持久化恢复生效。
- 选区历史改用 `\x00` 分隔解析，先执行 Git 再开面板；Shelf 改用 `git add -N` 生成标准补丁并区分新增/修改。
- Log 服务端增加请求序号保护与 hasMore 终止标记，分页改为增量追加；多仓库动作按 repoRoot 路由。
- 侧边栏 Log 回到单仓口径并恢复 `ideaGit.logFiltered` 与筛选摘要；分支树补齐 ahead/behind/gone。
- Shelf 视图与 unshelvePick 统一读补丁搁置，标准 git stash 单列一组；菜单 when 条件与快捷键补齐 IDEA 约定。

## 10. 第三轮审查修复

- 测试与行尾：`.gitattributes` 统一 LF，Webview 解析正则兼容 CRLF，仓库测试固定 `core.autocrlf` 并使用实际分支名。
- Blame：热力图按 8 档量化、作者色相稳定映射、`-w/-M/-C` 独立开关、Show Diff 走 `repoRoot` 解析仓库。
- 冲突：仅保留「保留冲突两侧」语义并先打开文件，合并编辑器打开失败时回落三方 diff，`mergeEditorAvailable` 用后复位。
- 比较与历史：Compare Versions 与 Squash 按提交时间排序，对比视图本地化并使用目录树，右侧文件支持反向撤销且错误提示本地化。

## 11. 后续可选增强清单

1. **扩展自动化测试覆盖**：目前已有 18 个测试文件共 221 项（清单冒烟、解析器/缓存、真实临时仓库的 `git` 写操作、Commit / Log 面板假 DOM 交互、跨平台路径与 i18n 护栏），后续可继续补充 Windows 实机回归与发布流水线端到端校验。
2. **历史归档资料**：早期未随 VSIX 打包的参考截图与过程笔记（`docs/idea-vcs-features.md`、`docs/reference/`、`research/screenshots/`、`SESSION.md`）按需补录即可，不影响开发与发布。


## 最新增量（v1.1.7）

- 标签不再按字母序排列：Branches 树、Git Log 分支列表、删除/签出标签快捷列表统一改为"最新在前"（数字段按数值比较，非版本形态标签排在版本标签之后）。在真实仓库列表（`<workspace>`，含 `v20261214` → `v20260317` 及 `v1.0.0-...` 混合形态的 90+ 个标签）上实测顺序正确。`npm test` 196/196、`npm run build`、`npm run package` 通过。


## 增量（v1.1.8，2026-12-21）

- 修文档版本顺序：README 与 CHANGELOG 按最新在前排列（此前 README 基本是升序、CHANGELOG 末尾 1.0.2/1.1.0 倒置），并新增 smoke 护栏（版本小节必须严格递减、首条 = package.json version，已做变异验证）。
- 修 `ideaGit.branchSort` 死选项：`protectcurrentbranch` 此前不生效（代码只判 refname），现在按日期排序且把当前分支置顶。
- 源头标签排序改 `-creatordate`（annotated 标签此前 committerdate 为空、回退 refname 升序）。

## 增量（v1.1.9，2026-12-23）

- README 精简（owner 拍板）：删除 8 个旧版本段，只保留最新一版摘要 + Changelog 链接，134 → 53 行；版本历史只在 CHANGELOG 维护。smoke 护栏改为：CHANGELOG 严格递减 + README 恰好 1 段且等于 package.json version（防止旧段塞回 README）。

## 增量（v1.1.10，2026-12-23）

- 多仓辨识（方案一）落地：`repoPresentation.js` 的 `candidatesFor` 改为从短到长生成候选，同级同名仓库先取 2 段（`env-alpha/billing-service`），仍有冲突才逐级补齐到 3 段，不再无条件带顶层前缀；`registerRepo` 动态注册后继续调用 `updateRepoPresentation`，新增单测锁定已注册仓库会即时改名。
- 展示入口统一 `repo.displayName || repo.name`：Branches、Shelf、状态栏、Push 弹窗、Interactive Rebase 弹窗、`pickRepo`（选项加 `detail: r.root`）及 Push / Pull / Fetch / Rollback / Hard Reset / Remotes / Worktrees 文案；worktree 默认目录名仍用 `repo.name`。
- tooltip 补齐完整路径：Branches 仓库节点（路径 + 当前分支 + 上游 + behind/ahead）、Shelf 仓库节点、状态栏、Push 卡片头；Branches 仓库节点 description 增加 `· ↓N ↑M` 角标，无差异时不留多余分隔符。
- 新增 `test/v1110.test.js` 覆盖三组同名 `billing-service`、唯一名、动态注册、三个视图渲染、推送载荷与文案护栏；`package.json` 版本升至 1.1.10。

## 增量（v1.1.11，2026-12-24）

- 根因：`src/views/commitPanel.js` 的 `showPopover` 调用仍写死坐标（提交历史 `30, 220`、Amend 目标 `40, 220`），按钮在面板底部而弹窗按左上角渲染 → 不跟按钮并向右/向下溢出被裁。
- 修法：`bindClick('historyBtn')`、`amendTargetBtn` 与 Amend 复选框在点击时 `getBoundingClientRect()` 取按钮矩形，存入 `state.pendingAnchors` 并作为 `anchor` 随 `requestHistory` / `requestAmendTargets` / `requestHeadMessage` 发给宿主；宿主回包原样带回 `anchor`，webview 收到后优先取当前按钮矩形（保证回包到达时已布局），再回落到随包锚点。
- `showPopover(items, x, y, anchorRect)` 新增锚定模式：贴按钮下方 4px，下方空间不足且上方更大时上翻；左右 `clamp` 到视口 4px；上下文菜单仍按指针坐标。`positionPopover` 在 `resize` / `scroll`（捕获）时重算，`Escape` 与点击外部关闭。
- 样式：`#popover` 改 `width: max-content; max-width: min(480px, calc(100vw - 12px))`，`.pop-item` 加 `overflow: hidden; text-overflow: ellipsis` 并保持 `white-space: nowrap`，锚定菜单项 `title`/`aria-label` 给出全文。Amend 列表用 `checked` 标出当前目标，空列表回落到新增 i18n 键 `noCommits`（中英齐备）。Options 菜单也改锚定 `btnOpts`。
- 新增 `test/v1111.test.js`（5 项）：按钮回包携带 anchor、正下方展开、底部不足上翻到按钮上方、右侧钳制不溢出、旧回包锚点不覆盖实时矩形、Amend 目标锚定与列表渲染、样式/`Esc`/外部点击护栏、版本与 README/CHANGELOG/nls 一致性；`test/v1110.test.js` 与 `test/workbench.test.js` 的版本断言随 1.1.11 更新，`package.json` / `package-lock.json` 版本 1.1.11，CHANGELOG 顶部新增 `## 1.1.11`，README 单段更新到 1.1.11。
- 基线说明：工作区原分支 `<owner>/fix-commit-amend-popup` 停在 `bf041f9`（早于 v1.1.1–v1.1.10），已按 owner 指定的 main（v1.1.10 = `c7a327c`）重置后重新落地本次改动。

## 增量（v1.1.12，2026-12-31）

- 跨平台测试与路径分派：新增 `scripts/run-tests.js` 显式发现并排序传入 `test/*.test.js`（支持 `--no-symlinks`），同时兼容 Windows cmd/PowerShell、Linux 与 Node 22；修复 `test/v1110.test.js` 在 Windows 下的路径分隔符断言；`src/util.js` 的 `normalizePathForComparison` 与 `isSameOrChildPath` 按平台显式分派 `path.win32` / `path.posix` 并补单测。
- 全量双语国际化：将 `src/` 其余 11 个文件的用户可见中文全部迁入 `src/i18n.js`（310 对中英键，168 对 `package.nls*.json` 不变），新增 `test/i18n.test.js` 护栏拦截非注释代码行硬编码中文。
- 公开仓库脱敏与 CI 升级：脱敏 `CHANGELOG.md`、`STATUS.md`、`test/v1110.test.js` 中的内部仓名与个人路径，新增 `test/smoke.test.js` 防泄露护栏；`.github/workflows/release.yml` 与 `docs/release-workflow.yml` 统一改用 `npm run package` 并升级至 Node 24 兼容 Actions（`checkout@v7`、`setup-node@v7`、`action-gh-release@v3`）。
- 验证：WSL（Linux）`npm test` 221/221 通过；Windows 本机 `npm test` 213 通过 / 8 跳过 / 0 失败、`npm run test:no-symlinks` 213 通过 / 8 跳过 / 0 失败、`npm run package` 正常打包 `dist/idea-git-workbench-1.1.12.vsix`。
