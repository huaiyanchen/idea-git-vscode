# IDEA Git Workbench 现状梳理（2026-12-09）

## 1. 工作区恢复状态

原工作目录 `D:\finedev\idea-git-workbench` 已不存在，当前 `F:\Mydev\idea-git-workbench` 中保留了最新打包产物 **`idea-git-1.0.2.vsix`**（2026-12-02 产出，92.9 KB）。

本次已完成：
- 将 `idea-git-1.0.2.vsix` 内的完整插件代码解包到 `F:\Mydev\idea-git-workbench/`（同时保留原 `.vsix` 不动）。
- 因 `1.0.2` 为纯 CommonJS JavaScript 实现（无 TypeScript 编译/混淆，零运行时依赖），已同步还原 `src/` 与 `out/` 两份代码，并补齐 `scripts/build.js`（`npm run build` 已可直接运行）。
- 归档调研与改造记录到 `docs/idea-git-plan.md` 与本文件 `STATUS.md`。

## 2. 版本演进脉络

| 阶段 | 版本 | 关键变化 |
| --- | --- | --- |
| 早期迭代（11 月） | `0.1.0` – `0.8.0` | TypeScript 架构；搭建双活动栏（Commit / Git）、四窗格 Git Log、Group By + Compact Directories、三态文件夹复选框、零 git 刷新性能模型 |
| 肌肉记忆 + UI 重做（12-01） | `0.9.0` | 修复死快捷键与多仓库错仓、远程/标签/Smart Checkout、Branches/VCS/Push 弹窗、Amend 回填、IDEA New UI 视觉与 SVG 图标 |
| 完整功能重构（12-02，**当前代码**） | `1.0.2` | 转为纯 JS 零依赖架构；新增多 Changelist、块级部分提交（Hunk Dialog）、独立 Push/Rebase 对话框、Before-Commit 检查、AI 生成提交信息、双语 i18n、Worktrees、补丁导入导出 |

## 3. 当前 `v1.0.2` 代码结构与规模

- **命令数**：116 个 `ideaGit.*` 命令
- **快捷键**：13 组 IDEA 快捷键（受 `ideaGit.useIdeaKeybindings` 控制）
- **设置项**：23 个 `ideaGit.*` 配置（含 `ideaGit.ai.*` 4 项）
- **国际化**：英文 `package.nls.json` + 中文 `package.nls.zh-cn.json` + `src/i18n.js`

| 模块 | 文件 | 职责 |
| --- | --- | --- |
| 入口与上下文 | `src/extension.js`, `src/context.js`, `src/commands.js`, `src/util.js`, `src/i18n.js` | 激活装配、多仓库扫描、116 个命令注册、中英文切换 |
| Git 核心层 | `src/git/cli.js`, `repo.js`, `actions.js`, `parsers.js`, `rebaseTodo.js` | 直连系统 `git` CLI、状态/日志/引用/Blame 解析、写操作（Smart Checkout、Rollback、Changelist/Staging 提交、Rebase 等） |
| Commit 工具窗 | `src/views/commitPanel.js` | 多 Changelist、Group By / Compact Directories、Amend、Before-Commit 检查、草稿持久化、AI 提交信息入口 |
| Git 工具窗与树视图 | `src/views/branches.js`, `src/views/shelf.js`, `src/views/logView.js` | Branches 树（收藏/可更新/Worktrees）、Shelf 树（补丁导入导出）、侧栏紧凑版 Git Log |
| 独立 UI 与编辑器增强 | `src/ui/logPanel.js`, `pushDialog.js`, `rebaseDialog.js`, `hunkDialog.js`, `blame.js`, `blobProvider.js`, `decorations.js`, `statusBar.js` | 四窗格 Git Log 标签页、Push Commits 窗口、可视化 Interactive Rebase 窗口、块级 Partial Commit 窗口、Blame (`-w -M -C`)、状态栏分支挂件 |
| AI 能力 | `src/ai/commitMessage.js` | 根据改动 diff 调用 OpenAI 兼容接口生成提交信息 |

## 4. 缺失项与待处理清单

1. **未随 VSIX 打包的开发资产**（原 `.vscodeignore` 排除了这些目录）：
   - `test/` 自动化测试套件（`package.json` 的 `npm test` 指向 5 个测试文件，目前目录不存在）
   - `scripts/package-vsix.py` 与 `scripts/make-sample.js`（打包与样例仓库脚本；当前已补 `scripts/build.js`，打包可改用 `npx @vscode/vsce package` 或补回脚本）
   - 历史文档与截图：`docs/idea-vcs-features.md`、`docs/reference/`、`research/screenshots/`、`SESSION.md`
2. **尚未建 Git 仓库**：当前 `F:\Mydev\idea-git-workbench` 尚未 `git init`，建议确认内容无误后初始化 git 并做首次提交，防止后续迭代丢源码。
3. **版本文案细节**：`package.json` 版本为 `1.0.2`，`README.md` 标题仍写 `v1.0.0`。
