# IDEA Git 插件「好用化」调研与方案（归档）

> 来源：2026-12-01 对 `0.8.0` 版的调研记录，指导了 `0.9.0` 与后续 `1.0.x` 的演进方向。

## 调研结论：为什么「不好用」

前 8 轮迭代主要在**还原 IDEA 的外观**（Commit 树、Log 排版、徽标颜色），但 **IDEA 用户的肌肉记忆和 Git 语义**有多处是断的或做反了。逐条核对代码后发现：

### A. 快捷键 / 入口（肌肉记忆直接失效）

| IDEA 习惯 | 0.8.0 现状 | 问题 |
| --- | --- | --- |
| `Ctrl+K` 任意位置呼出 Commit 并聚焦消息框 | 绑定条件 `scmProvider == idea-git && !editorTextFocus` | SCM Provider 默认不注册 → **永远不触发**；且编辑器里也被排除 |
| `Ctrl+Shift+K` = **Push 对话框**（先看待推送的提交） | 绑成了 Commit and Push | 语义错误，且同样永远不触发 |
| `Ctrl+T` 任意位置 Update Project（所有仓库） | `!editorTextFocus`、只更新第一个仓库 | 编辑器里按不出来；多仓库只更新一个 |
| `` Alt+` `` VCS Operations 弹窗 | 无 | 缺失 |
| 状态栏分支挂件 / `` Ctrl+Shift+` `` Branches 弹窗 | 状态栏默认关闭，点击只给一个 checkout 列表 | IDEA 最常用的入口缺失 |
| `Ctrl+Alt+Z` Rollback | 无 | 缺失 |

### B. Git 语义（真 bug）

1. **Checkout 远程分支失败**：执行 `git switch origin/foo`，git 直接报错 *a branch is expected, got remote branch*。IDEA 的做法是建同名本地跟踪分支（已存在则切过去）。
2. **Checkout 标签失败**：`git switch refs/tags/x` 没带 `--detach`。
3. **没有 Smart Checkout**：工作区有改动时只提示「可能失败」。IDEA 是先尝试，被 git 拒绝后再给 *Smart Checkout*（stash → 切换 → 恢复）/ *Force Checkout*。
4. **多仓库错仓**：branchMerge / Rebase / Delete / Rename / Create / Compare / tag / shelf 等命令一律用 `ctx.primary`，**在仓库 B 的分支上右键 Merge，实际合并的是仓库 A**。
5. **Push 无预览**：直接推送。IDEA 的 Push 对话框会按仓库列出待推送提交；推送被拒（non-fast-forward）时还会提供 *Rebase / Merge 后再推*。
6. **Commit and Push** 提交完直接推送，IDEA 是提交完再弹 Push 对话框。
7. **Amend 勾上后消息框不回填**上一次提交的信息（IDEA 会回填，取消勾选时还原）。
8. **Update Project** 每次都要选 Merge/Rebase，没有「记住选择」；完成后也不告诉你更新了多少。

### C. Commit 面板

- 多选后点 Show Diff 会逐个打开 N 个 diff 标签页。IDEA 是一个 diff 窗口里用 F7 / 箭头切文件 → 改用 VS Code 的**多文件对比编辑器**（`vscode.changes`）。
- 键盘：缺 `Ctrl+D` 看 diff、`空格` 勾选、`F4` 打开源文件、`↑/↓` 移动、`Ctrl+Alt+Z` 回滚。
- UI：从 Unicode 符号 + 浏览器原生复选框升级为 IDEA New UI 矢量 SVG 图标、15×15 圆角复选框、浮动圆角胶囊选区、扁平蓝色 `last commit ▾`、可拖动分割条与 JetBrains Blue 主按钮。
