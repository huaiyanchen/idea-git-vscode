# IDEA Git Workbench for VS Code (v1.1.8)

在 VS Code / Cursor / Qoder 中完整复刻 **IntelliJ IDEA 的 Git 工具窗、工作流与快捷键习惯**。全部命令直连系统 `git` CLI，零外部运行时依赖，不与内置 Git 扩展抢占 SCM 视图。

## 安装与开发

### 直接安装 VSIX

在 VS Code 中按 `Ctrl+Shift+P` → `Extensions: Install from VSIX…`，选择 `idea-git-workbench-1.1.8.vsix`，或命令行安装：

```bash
code --install-extension idea-git-workbench-1.1.8.vsix
```

### 本地开发与测试

```bash
npm run build      # 复制 src/ → out/
npm test           # 运行全部 5 层自动化测试（解析器 / 真实 git / Commit 假 DOM / Log 假 DOM / activate 冒烟）
npm run package    # 打包 dist/idea-git-workbench-1.1.8.vsix
npm run make-sample # 生成 sample/ 样例仓库用于 F5 调试
```

## 核心特性（完整 IDEA 体验）

- **独立双活动栏入口**：**Commit（`Alt+0`）** 与 **Git（`Alt+9`，含 Git Log / Branches / Shelf）**。
- **Commit 工具窗**：
  - **多 Changelist 管理**：支持 `New Changelist…`、`Set Active`、`Move to Another Changelist (Alt+Shift+M)`、重命名与删除。
  - **Group By 与 Compact Directories**：支持按 Repository / Module / Directory 分组、单子目录链压缩（Compact Middle Packages）、三态文件夹复选框与增量 DOM 更新（勾选不重建树、不丢滚动位置）。
  - **块级部分提交（Partial / Chunk Commit）**：右键修改文件按 Hunk 勾选提交，未选代码块留在工作区。
  - **Amend 与修订更早提交**：支持 `Amend HEAD` 与对历史提交执行 `fixup + autosquash`。
  - **Before-Commit 检查**：提交前自动扫描改动中的 `TODO`、`FIXME`、`debugger`、`console.log` 与冲突标记。
  - **安全 Rollback**：支持直接回滚或先 `Shelve Backup & Rollback`。
- **四窗格 Git Log（编辑器标签页 + 侧栏紧凑版）**：
  - `Branches 窗格 | 矢量 SVG 提交图列表 | Changed Files / Commit Details`。
  - 合并提交空心圆点、双时间（Authored / Committed）、异作者 `*` 标记、`In N branches` 分支摘要。
  - 完整历史改写：**Undo Commit…**（撤回并回填提交框）、**Edit Commit Message (Reword)…**、**Drop Commit…**、**Squash Commits…**、**可视化 Interactive Rebase 窗口**、**Push All up to Here…**、**Reset (Soft / Mixed / Keep / Hard)**、**Cherry-Pick to Changelist (No Commit)**、**Cherry-Pick Selected Changes**。
  - `Ctrl`/`Shift` 多选提交后一键复制去重排序后的全部相对路径。
- **Branches & 同步**：
  - **Smart Checkout**：切换分支遇本地改动冲突时自动提供 `Stash → Checkout → Pop`。
  - **Favorite Branches ★** 收藏置顶、`↓N 可更新` / `↑N 待推送` 标记、`Checkout and Rebase onto Current`、`Pull into Current (Merge/Rebase)`、`Get File from Branch`、**Manage Remotes**、**Git Worktrees**。
  - **Push Commits 对话框（`Ctrl+Shift+K`）**：多仓待推预览、`--force-with-lease`、`Push Tags (Current/All)`。
  - **Update Project（`Ctrl+T`）**：多仓统一 Fetch + Merge/Rebase（带 `--autostash`）。
- **Annotate / Blame（`Alt+B`）**：默认启用 `-w -M -C`，行内幽灵提示 + 全文件左侧槽注释，Hover 支持跳转 Git Log 与 **Annotate Previous Revision**；`Alt+Shift+H` 查看选中行历史（`git log -L`）。
- **Shelf & Patch & Conflicts**：Shelf 支持 `Unshelve (Ctrl+Shift+U)`、`Create Patch…`、`Apply Patch…`、`Import Patch to Shelf…`；冲突解决器支持 `Accept Yours` / `Accept Theirs` / 打开合并编辑器。

## v1.1.8 文档顺序与分支排序选项

- README 与 CHANGELOG 的版本小节统一按最新在前排列（v1.1.7 → v1.0.2），并加了自动化护栏：以后插入顺序错误 `npm test` 直接拦下。
- `ideaGit.branchSort` 三个选项全部生效：`protectcurrentbranch` 现在会把当前分支钉在本地列表最上面（此前等于没选）。
- 标签在源头就按最新排列（`-creatordate`，annotated 标签带 tagger 日期），Branches 树与 Git Log 的 Tags 到达时已是最新的。

## v1.1.7 标签按最新在前排序

- Branches 树、Git Log 的分支列表、以及删除/签出标签的快捷列表，标签现在按"最新在前"排列：数字段按数值比较（`v1.10` 在 `v1.9` 之上，`v20261214` 在 `v20261207` 之上），非版本形态的标签排在版本标签之后，发布标签始终在最上面。

## v1.1.6 右键单文件独占提交与扫描提速

- 右键某个文件选 "Commit File…" 现在**只提交这一个文件**，其余已勾选的文件会被清掉 —— 与 IDEA 原生语义一致。这是行为变更：v1.1.5 及以前，其余勾选的文件会留在列表里一起提交。需要保留原有行为的调用方可以显式要求。
- 按需扫描不再对每个目录做真实路径解析：只对真正判定为仓库的目录做归一化（慢盘上纯扫描约快 2.7 倍），机器繁忙时也不会顶到 3 秒扫描预算的边缘。

## v1.1.5 多仓列表与响应性修复

- 同一个仓库不会再在列表里出现两次：发现到的仓库与动态登记的仓库现在用同一套归一化键比对，在大小写不敏感的文件系统（Windows）上也不会重复登记。
- 打开文件不再被按需扫描卡住：扫描放到后台分片执行、只对真正发现仓库的路径做真实路径解析（慢盘上启动扫描约减半），截断提示整轮只写一条。
- 新发现仓库时会顺带扫它的父目录，同级仓库（如与 `sellstd_service` 平级的 `sellstd_webapp`）也会一并进入仓库列表。
- 嵌套仓库仍然遵循「最内层优先」：文件属于扫描深度之下的内层仓库时，会归到内层仓库而不是外层仓库（用纯文件系统的轻量探测，不阻塞打开文件；探测结果按目录缓存，同目录再开文件不重复探测）。
- 文件归属保持最内层仓库优先。同名仓库用逐级加长的路径消歧，跨工作区以绝对路径兜底；Log 与 Commit 增加独立 root 调色板的色条/色点，并显示完整路径。

## v1.1.4 深层仓库发现与多仓辨识

- `ideaGit.scanSubfolders` 默认提升至 3（按工作区根为第 1 层可发现第 4 层仓库），设置界面与运行时上限统一为 6；新增 `ideaGit.scanNestedRepos`（默认开启）继续发现仓库内部嵌套的仓库。
- 快速扫描与按需加深扫描均有 20000 个目录 / 3 秒预算，触顶写入输出通道。打开或切换到未归属文件时只扫描对应子树，发现的仓库进入 `ctx.repos`，Branches 与 Commit 面板随之刷新。
- 扫描走词法路径、不再逐目录解析真实路径（慢盘上启动时间约减半）；按需加深扫描放到后台分片执行，打开文件不会被它卡住，截断提示也只写一条。

## v1.1.3 健壮性收尾

- 刷新并发数在运行时也夹到 32：设置里手改成 1000 也不会一次拉起全部仓库（`src/extension.js` 轮询与 `src/context.js` 的 `refreshAll`）。
- 行内 Blame 的缓存指纹加上 ctime：在 mtime 粒度为 1 秒的文件系统上，同秒内同大小的改写不再命中旧归属。
- 分支名判定只挡 ASCII 空白与控制符：含 NBSP 等 Unicode 空白的名字仍能正常筛选，不再静默退化成"全部提交"。
- 持续仓库事件下的界面合帧行为补上回归护栏，1 秒上限被改坏时测试会失败。

## v1.1.2 多仓性能与界面修复

- 多仓打开时的进程风暴收敛：仓库刷新走并发池（`ideaGit.refreshConcurrency`，默认 4），保存文件只刷新它所属的那一个仓库，后台轮询降为 50 秒且只读工作区状态，窗口聚焦只做轻量刷新。
- 状态没变化就不重绘：仓库在状态签名相同的情况下不再广播变更，界面刷新按帧合并，N 个仓库不再触发 N 次全量重绘。
- Log 面板在不可见时不再后台拉取历史，重新可见时才补数据；"加载更多"改为增量追加，不再从头重拉整段历史并重算提交图。
- 作者统计改用 `git shortlog` 并按 HEAD 缓存；行内 Blame 的单行查询不再做跨文件复制检测并按（文件、行、HEAD）缓存，超过 5000 行的大文件跳过自动行内提示；所有 Git 调用都有超时保护，网络传输使用独立的长超时。
- 仓库数量上限改为可配置（`ideaGit.maxRepos`，默认 64），扫描时跳过更多常见的构建产物目录。
- 界面修复：Log 面板三栏随窗口宽度收缩、顶栏按钮不再被挤出视口、改动文件标题栏不再挤成一团；弹层搜索提示按场景区分，分支菜单补齐分支名，日志里的"今天/昨天"随语言切换。
- 缺陷修复：关闭 Blame 标注后热力图不再残留；提交图不再把提交画到主干轨；Windows 下资源管理器状态角标恢复正常；Push Commits 窗口某个仓库失败时不再打不开整个窗口。

## v1.1.1 热修

- 工作区是仓库子目录时自动向上登记父仓库，`ideaGit.scanSubfolders` 默认深度提升至 2，外部深层文件可通过 `ensureRepoForFile` 动态定位仓库。
- Windows 路径按真实路径与大小写无关规则归一化，修复盘符大小写、目录大小写、空格和中文路径导致的仓库归属失败。
- 恢复 Git 子菜单中的分支弹窗、重置 HEAD、管理远程与克隆入口。
- 符号链接工作区保留词法仓库根（去重与归属比较才用真实路径），仓内相对路径先按词法计算、必要时回退真实路径，仍越界则拒绝并提示，不再把 `../` 路径交给 git；Changelist 与收藏键兼容 v1.1.0 词法根，并可读取 v1.1.1 的真实根旧键。
- 按右键资源定位仓库：工作区没有仓库时提示"当前工作区没有 Git 仓库"，文件不在仓库时提示一次后终止；异步发现完成后刷新引用与视图，并清理已删除的动态仓库。
- Log 作者菜单跟随按钮展开，自动上翻并限制在视口内。
- 命令统一使用 `Git (IDEA)` 分类，英文/中文标题清理为各自语言的短名。
- 侧栏 Git Log 与底部 Git 面板联动刷新、搜索、筛选和清除筛选。

## v1.1.0 更新

- 编辑器、资源管理器文件/目录与编辑器标签提供原生 **Git >** 子菜单，新增 Commit File、Compare with Branch or Tag、Show Current Revision、Reset HEAD、Clone。
- `Alt+9` 打开底部宽屏 Git Log；多仓分支树、按 remote 分组、收藏置顶、`sha + parents` SVG 泳道、目录文件树、多提交聚合与可持久化三栏宽度。
- Commit 新增 **Commit / Shelf** 双 Tab；Shelf 使用 `.git/idea-shelf/` 命名补丁与 JSON 元数据，和标准 Git Stash 命令分离。
- Commit 支持节点菜单、键盘导航、Preview Diff、IDEA 文件计数和 VS Code Error/Warning 诊断跳转。
- Show History for Selection 升级为提交列表 + 高亮 Diff 的结构化视图。
- P2 新增分支/版本对比视图（双方独有提交、差异文件与 Swap）、单文件反向撤销、Blame 新旧/作者热力着色及原生冲突合并入口。
- Shelf 视图与 `Unshelve` 统一使用 `.git/idea-shelf/` 补丁搁置，标准 `git stash` 条目单列一组；右侧文件右键支持 `Revert Selected Changes`。

## 快捷键速查（`ideaGit.useIdeaKeybindings`）

| 快捷键 (Win/Linux) | 快捷键 (macOS) | 操作 |
| --- | --- | --- |
| `Alt+0` | `Cmd+0` | 打开 Commit 工具窗 |
| `Alt+9` | `Cmd+9` | 打开 Git 工具窗 |
| `Ctrl+K` | `Cmd+K` | 聚焦 Commit 并进入提交框 |
| `Ctrl+Shift+K` | `Cmd+Shift+K` | 打开 Push Commits 对话框 |
| `Ctrl+T` | `Cmd+T` | Update Project |
| ``Alt+` `` | `Ctrl+V` | VCS Operations 快捷弹窗 |
| ``Ctrl+Shift+` `` | `Cmd+Shift+` `` | Branches 快捷弹窗 |
| `Ctrl+Alt+Z` | `Cmd+Alt+Z` | Rollback 当前文件 |
| `Alt+Shift+M` | `Alt+Shift+M` | Move to Another Changelist |
| `Ctrl+Shift+U` | `Cmd+Shift+U` | Unshelve… |
| `Alt+B` | `Cmd+Option+B` | Annotate with Git Blame (`-w -M -C`) |
| `Alt+Shift+H` | `Cmd+Option+H` | Show History for Selection |
| `Ctrl+Enter` / `Ctrl+Shift+Enter` | `Cmd+Enter` / `Cmd+Shift+Enter` | Commit / Commit and Push（Commit 框内） |
