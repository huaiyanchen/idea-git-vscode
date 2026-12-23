# IDEA Git Workbench for VS Code (v1.1.9)

在 VS Code / Cursor / Qoder 中完整复刻 **IntelliJ IDEA 的 Git 工具窗、工作流与快捷键习惯**。全部命令直连系统 `git` CLI，零外部运行时依赖，不与内置 Git 扩展抢占 SCM 视图。

## 安装与开发

### 直接安装 VSIX

在 VS Code 中按 `Ctrl+Shift+P` → `Extensions: Install from VSIX…`，选择 `idea-git-workbench-1.1.9.vsix`，或命令行安装：

```bash
code --install-extension idea-git-workbench-1.1.9.vsix
```

### 本地开发与测试

```bash
npm run build      # 复制 src/ → out/
npm test           # 运行全部 5 层自动化测试（解析器 / 真实 git / Commit 假 DOM / Log 假 DOM / activate 冒烟）
npm run package    # 打包 dist/idea-git-workbench-1.1.9.vsix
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

## v1.1.9 文档更新与排序修复

- README 精简：全部版本历史移入 [Changelog](./CHANGELOG.md)，本页只保留最新一版摘要。
- README 与 CHANGELOG 的版本小节统一按最新在前排列，并加了自动化护栏：以后插入顺序错误 `npm test` 直接拦下。
- `ideaGit.branchSort` 三个选项全部生效：`protectcurrentbranch` 会把当前分支钉在本地列表最上面。
- 标签在源头就按最新排列（`-creatordate`），Branches 树与 Git Log 的 Tags 到达时已是最新的。
- 各版本历史见 [Changelog](./CHANGELOG.md)。
