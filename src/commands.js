'use strict';

const fs = require('fs');
const { tagVersionCompare } = require('./ui/logModel');
const path = require('path');
const vscode = require('vscode');
const actions = require('./git/actions');
const { makeBlobUri } = require('./ui/blobProvider');
const { openPushDialog } = require('./ui/pushDialog');
const { openInteractiveRebaseDialog } = require('./ui/rebaseDialog');
const { openPartialCommitDialog } = require('./ui/hunkDialog');
const { getConfig, shortSha, isSameOrChildPath, repoRelativePath } = require('./util');
const { DEFAULT_CL_ID } = require('./context');
const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const { runGit } = require('./git/cli');
const { openSelectionHistory } = require('./ui/selectionHistory');
const { openCompareView } = require('./ui/compareView');
const { getLocale, getMessages } = require('./i18n');
const shelfStore = require('./git/shelf');

function registerAllCommands(extCtx, services) {
  const { ctx, commitPanel, branchesProvider, shelfProvider, sidebarLog, panelLog, logManager, blame, output } = services;

  const reg = (id, fn) => {
    const disp = vscode.commands.registerCommand(id, async (...args) => {
      try {
        return await fn(...args);
      } catch (err) {
        vscode.window.showErrorMessage(`IDEA Git [${id}]: ${err?.message || err}`);
      }
    });
    extCtx.subscriptions.push(disp);
  };

  const pickRepo = async (arg) => {
    if (arg?.repo) return arg.repo;
    if (arg?.repoRoot) {
      const repo = ctx.repos.find((r) => r.root === arg.repoRoot);
      if (!repo) showMissingRepoMessage();
      return repo || null;
    }
    if (arg instanceof vscode.Uri) {
      const repo = await ctx.repoForFile(arg.fsPath);
      if (!repo) {
        showMissingRepoMessage();
      }
      return repo;
    }
    if (ctx.repos.length === 0) {
      showNoRepoMessage();
      return null;
    }
    if (ctx.repos.length === 1) return ctx.repos[0];
    if (ctx.activeRepo) return ctx.activeRepo;
    const picked = await vscode.window.showQuickPick(
      ctx.repos.map((r) => ({ label: r.displayName || r.name, description: r.state.branch, detail: r.root, repo: r })),
      { placeHolder: '选择 Git 仓库' }
    );
    return picked ? picked.repo : null;
  };

  const repoOwningFile = (fsPath) => {
    if (!fsPath) return null;
    let best = null;
    for (const r of ctx.repos) {
      if (isSameOrChildPath(r.root, fsPath) && (!best || r.root.length > best.root.length)) best = r;
    }
    return best;
  };

  const logTargets = () => [sidebarLog, panelLog].filter(Boolean);

  const refreshLogs = () => {
    sidebarLog?.refresh();
    panelLog?.refresh();
  };

  const applyLogFilter = (patch) => {
    for (const target of logTargets()) target.setFilter(patch);
  };

  const resolveActiveFile = async (arg, out = null) => {
    if (arg?.repoRoot && arg?.relPath) {
      const repo = ctx.repos.find((r) => r.root === arg.repoRoot);
      if (!repo) return null;
      const absPath = path.resolve(repo.root, arg.relPath);
      if (!isSameOrChildPath(repo.root, absPath)) return null;
      const relPath = repoRelativePath(repo.root, absPath);
      if (!relPath) return null;
      return { repo, relPath, absPath };
    }
    const uri = arg instanceof vscode.Uri ? arg : vscode.window.activeTextEditor?.document?.uri;
    if (!uri || uri.scheme !== 'file') return null;
    const repo = await (repoOwningFile(uri.fsPath) || ctx.ensureRepoForFile(uri.fsPath));
    if (!repo) return null;
    const relPath = repoRelativePath(repo.root, uri.fsPath);
    if (!relPath) {
      showPathOutsideRepoMessage();
      if (out) out.error = 'path';
      return null;
    }
    return { repo, relPath, absPath: uri.fsPath };
  };

  const showMissingRepoMessage = () => {
    vscode.window.showWarningMessage(getMessages().repoNotFound);
  };

  const showNoRepoMessage = () => {
    vscode.window.showInformationMessage(getMessages().noRepoInWorkspace);
  };

  const showPathOutsideRepoMessage = () => {
    vscode.window.showWarningMessage(getMessages().pathOutsideRepo);
  };

  const requireRepoForFile = async (arg) => {
    const out = {};
    const f = await resolveActiveFile(arg, out);
    if (!f && out.error !== 'path') showMissingRepoMessage();
    return f;
  };

  const pickBranch = async (repo, placeHolder) => {
    const refs = [...repo.state.refs.local, ...repo.state.refs.remote, ...repo.state.refs.tags];
    const pick = await vscode.window.showQuickPick(
      refs.map((branch) => ({ label: branch.name, description: branch.kind, branch })),
      { placeHolder, matchOnDescription: true }
    );
    return pick && pick.branch;
  };

  const sortShasByDate = async (repo, shas) => {
    const dates = new Map();
    for (const sha of shas) {
      const res = await repo.getLog({ text: sha, maxCount: 1, graph: false });
      dates.set(sha, res[0]?.commitDate || '');
    }
    return shas.slice().sort((a, b) => new Date(dates.get(a) || 0) - new Date(dates.get(b) || 0));
  };

  const doSmartCheckout = async (repo, refName, isRemote = false) => {
    try {
      await actions.checkoutRef(repo, refName, { createLocalFromRemote: isRemote });
      vscode.window.showInformationMessage(`已切换到分支 ${refName}`);
    } catch (err) {
      const msg = String(err.message || '');
      const isDirtyConflict = /overwritten by checkout|commit your changes or stash them|local changes/i.test(msg);
      if (isDirtyConflict && getConfig('smartCheckout', true)) {
        const choice = await vscode.window.showWarningMessage(
          `本地未提交改动与目标分支 ${refName} 冲突。是否执行 IDEA Smart Checkout（自动暂存 → 切换 → 恢复）？`,
          { modal: true },
          'Smart Checkout',
          'Force Checkout (丢弃冲突改动)'
        );
        if (choice === 'Smart Checkout') {
          const res = await actions.smartCheckout(repo, refName, { createLocalFromRemote: isRemote });
          if (res.hadConflicts) {
            vscode.window.showWarningMessage('Smart Checkout 恢复改动时产生冲突，请使用 Resolve Conflicts 处理。');
          } else {
            vscode.window.showInformationMessage(`Smart Checkout 已完成，当前分支：${refName}`);
          }
          return;
        }
        if (choice === 'Force Checkout (丢弃冲突改动)') {
          await actions.resetBranch(repo, 'HEAD', 'hard');
          await actions.checkoutRef(repo, refName, { createLocalFromRemote: isRemote });
          return;
        }
        return;
      }
      throw err;
    }
  };

  /* ──────────────────────── Tool Windows & Popups ──────────────────────── */

  reg('ideaGit.openCommitToolWindow', () => vscode.commands.executeCommand('ideaGit.commit.focus'));
  reg('ideaGit.openGitToolWindow', () => vscode.commands.executeCommand('ideaGit.panelLog.focus'));
  reg('ideaGit.commitDialog', async () => {
    await vscode.commands.executeCommand('ideaGit.commit.focus');
    commitPanel.focusCommitBox();
  });
  reg('ideaGit.showConsole', () => output.show(true));
  reg('ideaGit.refresh', async () => {
    await ctx.refreshAll();
    commitPanel.refresh(true);
    branchesProvider.refresh();
    shelfProvider.refresh();
    refreshLogs();
  });

  // IDEA Alt+` (macOS Ctrl+V) VCS Operations Popup
  reg('ideaGit.vcsOperations', async () => {
    const items = [
      { label: '1. Commit…', description: 'Ctrl+K', cmd: 'ideaGit.commitDialog' },
      { label: '2. Rollback Current File…', description: 'Ctrl+Alt+Z', cmd: 'ideaGit.rollbackFile' },
      { label: '3. Update Project…', description: 'Ctrl+T', cmd: 'ideaGit.updateProject' },
      { label: '4. Push Commits…', description: 'Ctrl+Shift+K', cmd: 'ideaGit.pushDialog' },
      { label: '5. Branches…', description: 'Ctrl+Shift+`', cmd: 'ideaGit.branchesPopup' },
      { label: '6. Compare with HEAD', cmd: 'ideaGit.diffHead' },
      { label: '7. Show File History', cmd: 'ideaGit.fileHistory' },
      { label: '8. Show History for Selection', description: 'Alt+Shift+H', cmd: 'ideaGit.fileHistorySelection' },
      { label: '9. Annotate with Git Blame', description: 'Alt+B', cmd: 'ideaGit.annotateFile' },
      { label: '10. Partial / Chunk Commit…', cmd: 'ideaGit.commitPartial' },
      { label: '11. Shelve Changes…', cmd: 'ideaGit.stashPush' },
      { label: '12. Unshelve…', description: 'Ctrl+Shift+U', cmd: 'ideaGit.unshelvePick' },
      { label: '13. New Changelist…', cmd: 'ideaGit.changelistNew' },
      { label: '14. Create Patch…', cmd: 'ideaGit.patchCreate' },
      { label: '15. Apply Patch…', cmd: 'ideaGit.patchApply' },
      { label: '16. Manage Remotes…', cmd: 'ideaGit.remotesManage' },
      { label: '17. Manage Git Worktrees…', cmd: 'ideaGit.worktreeManage' },
      { label: '18. Resolve Conflicts…', cmd: 'ideaGit.resolveConflicts' },
    ];
    const pick = await vscode.window.showQuickPick(items, { placeHolder: 'VCS Operations Popup (IDEA)' });
    if (pick) await vscode.commands.executeCommand(pick.cmd);
  });

  // IDEA Ctrl+Shift+` Branches Popup
  reg('ideaGit.branchesPopup', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const refs = repo.state.refs;
    const items = [
      { label: '$(plus) New Branch…', action: 'new' },
      { label: '$(cloud-download) Update Project (Ctrl+T)', action: 'update' },
      { label: '$(arrow-up) Push Commits… (Ctrl+Shift+K)', action: 'push' },
      { label: 'Local Branches', kind: vscode.QuickPickItemKind.Separator },
      ...refs.local.map((b) => ({
        label: `${ctx.isFavoriteBranch(repo.root, b.name) ? '★ ' : ''}${b.isCurrent ? '$(check) ' : '$(git-branch) '}${b.name}`,
        description: `${b.behind ? `↓${b.behind} ` : ''}${b.ahead ? `↑${b.ahead}` : ''}`.trim(),
        branch: b,
        isRemote: false,
      })),
      { label: 'Remote Branches', kind: vscode.QuickPickItemKind.Separator },
      ...refs.remote.map((b) => ({
        label: `${ctx.isFavoriteBranch(repo.root, b.name) ? '★ ' : ''}$(cloud) ${b.name}`,
        branch: b,
        isRemote: true,
      })),
    ];
    const picked = await vscode.window.showQuickPick(items, { placeHolder: `Git Branches — ${repo.displayName || repo.name} (${repo.state.branch})` });
    if (!picked) return;
    if (picked.action === 'new') return vscode.commands.executeCommand('ideaGit.branchCreate', { repo });
    if (picked.action === 'update') return vscode.commands.executeCommand('ideaGit.updateProject');
    if (picked.action === 'push') return vscode.commands.executeCommand('ideaGit.pushDialog', { repo });
    if (!picked.branch) return;

    const b = picked.branch;
    const sub = await vscode.window.showQuickPick(
      [
        { label: 'Checkout', act: 'checkout' },
        { label: `Checkout and Rebase onto '${repo.state.branch}'`, act: 'checkoutRebase' },
        { label: `New Branch from '${b.name}'…`, act: 'newFrom' },
        { label: `Merge '${b.name}' into '${repo.state.branch}'`, act: 'merge' },
        { label: `Rebase '${repo.state.branch}' onto '${b.name}'`, act: 'rebase' },
        ...(picked.isRemote
          ? [
              { label: `Pull into '${repo.state.branch}' Using Merge`, act: 'pullMerge' },
              { label: `Pull into '${repo.state.branch}' Using Rebase`, act: 'pullRebase' },
            ]
          : [{ label: 'Update (fast-forward)', act: 'update' }]),
        { label: `Compare with '${repo.state.branch}'`, act: 'compare' },
        { label: 'Show Diff with Working Tree', act: 'diffWT' },
        { label: 'Open in Git Log', act: 'log' },
        { label: ctx.isFavoriteBranch(repo.root, b.name) ? 'Remove from Favorites' : 'Add to Favorites ★', act: 'fav' },
        ...(!picked.isRemote && !b.isCurrent ? [{ label: 'Rename…', act: 'rename' }, { label: 'Delete…', act: 'delete' }] : []),
      ],
      { placeHolder: `分支操作：${b.name}` }
    );
    if (!sub) return;
    const ctxArg = { repo, branch: b };
    const map = {
      checkout: 'ideaGit.branchCheckout',
      checkoutRebase: 'ideaGit.branchCheckoutAndRebase',
      newFrom: 'ideaGit.branchCreate',
      merge: 'ideaGit.branchMerge',
      rebase: 'ideaGit.branchRebase',
      pullMerge: 'ideaGit.branchPullMerge',
      pullRebase: 'ideaGit.branchPullRebase',
      update: 'ideaGit.branchUpdate',
      compare: 'ideaGit.branchCompare',
      diffWT: 'ideaGit.branchDiffWorkingTree',
      log: 'ideaGit.branchShowLog',
      fav: 'ideaGit.branchToggleFavorite',
      rename: 'ideaGit.branchRename',
      delete: 'ideaGit.branchDelete',
    };
    if (map[sub.act]) await vscode.commands.executeCommand(map[sub.act], ctxArg);
  });

  /* ──────────────────────── Staging, Rollback, Diff, Blame, History ──────────────────────── */

  reg('ideaGit.stage', async (arg) => {
    const f = await requireRepoForFile(arg);
    if (f) await actions.stageFiles(f.repo, [f.relPath]);
  });
  reg('ideaGit.commitFile', async (arg) => {
    const f = await requireRepoForFile(arg);
    if (!f) return;
    ctx.setActiveRepo(f.repo);
    await vscode.commands.executeCommand('ideaGit.commit.focus');
    await commitPanel.focusFilesForCommit([{ repoRoot: f.repo.root, relPath: f.relPath }]);
  });
  reg('ideaGit.unstage', async (arg) => {
    const f = await requireRepoForFile(arg);
    if (f) await actions.unstageFiles(f.repo, [f.relPath]);
  });
  reg('ideaGit.stageAll', async (arg) => {
    const repo = await pickRepo(arg);
    if (repo) await actions.stageFiles(repo, ['.']);
  });
  reg('ideaGit.unstageAll', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const staged = repo.state.entries.filter((e) => e.staged).map((e) => e.path);
    if (staged.length) await actions.unstageFiles(repo, staged);
  });
  reg('ideaGit.discard', async (arg) => {
    const f = await requireRepoForFile(arg);
    if (!f) return;
    const ans = await vscode.window.showWarningMessage(`Rollback ${f.relPath}？`, { modal: true }, 'Rollback');
    if (ans === 'Rollback') await actions.discardFiles(f.repo, [f.relPath]);
  });
  reg('ideaGit.discardAll', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const ans = await vscode.window.showWarningMessage(`确认 Rollback ${repo.displayName || repo.name} 的全部本地改动？`, { modal: true }, 'Rollback All');
    if (ans === 'Rollback All') await actions.discardFiles(repo, repo.state.entries);
  });
  reg('ideaGit.rollbackFile', async (arg) => {
    const f = await requireRepoForFile(arg);
    if (!f) return;
    const ans = await vscode.window.showWarningMessage(`确认 Rollback 当前文件 ${f.relPath} 的未提交改动？`, { modal: true }, 'Rollback');
    if (ans === 'Rollback') await actions.discardFiles(f.repo, [f.relPath]);
  });

  reg('ideaGit.openFile', async (uri) => {
    if (uri instanceof vscode.Uri) await vscode.window.showTextDocument(uri);
  });

  reg('ideaGit.diff', (arg) => vscode.commands.executeCommand('ideaGit.diffHead', arg));
  reg('ideaGit.diffHead', async (arg) => {
    const f = await requireRepoForFile(arg);
    if (!f) return;
    const left = makeBlobUri(f.repo.root, 'HEAD', f.relPath);
    const right = vscode.Uri.file(f.absPath);
    await vscode.commands.executeCommand('vscode.diff', left, right, `${path.basename(f.relPath)} (HEAD ↔ Working Tree)`);
  });
  reg('ideaGit.diffIndex', async (arg) => {
    const f = await requireRepoForFile(arg);
    if (!f) return;
    const left = makeBlobUri(f.repo.root, ':0', f.relPath);
    const right = vscode.Uri.file(f.absPath);
    await vscode.commands.executeCommand('vscode.diff', left, right, `${path.basename(f.relPath)} (Index ↔ Working Tree)`);
  });
  reg('ideaGit.diffWithRevision', async (arg) => {
    const f = await requireRepoForFile(arg);
    if (!f) return;
    const commits = await f.repo.getLog({ filePath: f.relPath, maxCount: 30, graph: false });
    const pick = await vscode.window.showQuickPick(
      commits.map((c) => ({ label: `${shortSha(c.sha)} ${c.subject}`, description: c.authorName, sha: c.sha })),
      { placeHolder: `选择历史版本对比：${f.relPath}` }
    );
    if (!pick) return;
    const left = makeBlobUri(f.repo.root, pick.sha, f.relPath);
    const right = vscode.Uri.file(f.absPath);
    await vscode.commands.executeCommand('vscode.diff', left, right, `${path.basename(f.relPath)} (${shortSha(pick.sha)} ↔ Working Tree)`);
  });
  reg('ideaGit.compareWithBranchOrTag', async (arg) => {
    const f = await requireRepoForFile(arg);
    if (!f) return;
    const branch = await pickBranch(f.repo, `Compare ${f.relPath} with branch or tag`);
    if (!branch) return;
    await vscode.commands.executeCommand('vscode.diff', makeBlobUri(f.repo.root, branch.name, f.relPath), vscode.Uri.file(f.absPath), `${path.basename(f.relPath)} (${branch.name} ↔ Working Tree)`);
  });
  reg('ideaGit.showCurrentRevision', async (arg) => {
    const f = await requireRepoForFile(arg);
    if (!f) return;
    await vscode.window.showTextDocument(makeBlobUri(f.repo.root, 'HEAD', f.relPath), { preview: true });
  });
  reg('ideaGit.diffCommitFile', async (arg) => {
    const repo = arg?.repo || (arg?.repoRoot ? ctx.repos.find((r) => r.root === arg.repoRoot) : null) || (await pickRepo(arg));
    if (!repo || !arg?.sha || !arg?.file) return;
    const { sha, file } = arg;
    const parent = await repo.getFirstParent(sha);
    const left = makeBlobUri(repo.root, parent || EMPTY_TREE_SHA, file.origPath || file.path);
    const right = makeBlobUri(repo.root, sha, file.path);
    await vscode.commands.executeCommand('vscode.diff', left, right, `${path.basename(file.path)} (${shortSha(sha)})`);
  });
  reg('ideaGit.diffStashFile', async (arg) => {
    if (!arg?.repo || !arg?.stash || !arg?.file) return;
    const { repo, stash, file } = arg;
    const left = makeBlobUri(repo.root, `${stash.ref}^1`, file.origPath || file.path);
    const right = makeBlobUri(repo.root, stash.ref, file.path);
    await vscode.commands.executeCommand('vscode.diff', left, right, `${path.basename(file.path)} (${stash.ref})`);
  });

  reg('ideaGit.fileHistory', async (arg) => {
    const f = await requireRepoForFile(arg);
    if (!f) return;
    await logManager.openTab(f.repo, '__ALL__', { paths: f.relPath });
  });
  reg('ideaGit.fileHistorySelection', async (arg) => {
    const ed = vscode.window.activeTextEditor;
    const uri = arg instanceof vscode.Uri ? arg : ed?.document?.uri;
    if (!uri || uri.scheme !== 'file') return;
    if (!ed || ed.selection.isEmpty) {
      vscode.window.showInformationMessage(getLocale() === 'zh' ? '请先选择要查看历史的代码。' : 'Select some code to view its history.');
      return;
    }
    const f = await requireRepoForFile(arg);
    if (!f) return;
    if (path.resolve(uri.fsPath) !== path.resolve(f.absPath)) {
      const target = await vscode.workspace.openTextDocument(uri);
      const shown = await vscode.window.showTextDocument(target);
      vscode.window.showInformationMessage(getLocale() === 'zh' ? '已在编辑器中打开目标文件，请重新选择代码行后再执行。' : 'Opened the target file — select the lines again to view their history.');
      void shown;
      return;
    }
    const start = ed.selection.start.line + 1;
    const end = ed.selection.end.line + 1;
    await openSelectionHistory(f.repo, f.relPath, start, end);
  });

  reg('ideaGit.blameOptions', async () => {
    const mode = await vscode.window.showQuickPick(
      [
        { label: getMessages().optBlameAgeHeatmap, value: 'age' },
        { label: getMessages().optBlameAuthorColor, value: 'author' },
      ],
      { placeHolder: getMessages().blameColorModePlaceholder }
    );
    const cfg = vscode.workspace.getConfiguration('ideaGit');
    if (mode) await cfg.update('blameColorMode', mode.value, vscode.ConfigurationTarget.Global);
    const option = await vscode.window.showQuickPick(
      [
        { label: getMessages().optBlameIgnoreWhitespace, key: 'blameIgnoreWhitespace' },
        { label: getMessages().optBlameDetectMoves, key: 'blameDetectMoves' },
        { label: getMessages().optBlameDetectCopies, key: 'blameDetectCopies' },
      ],
      { placeHolder: getMessages().blameOptionsPlaceholder }
    );
    if (option) {
      const current = cfg.get(option.key, true);
      await cfg.update(option.key, !current, vscode.ConfigurationTarget.Global);
    }
    blame.colorMode = getConfig('blameColorMode', 'age');
    const active = vscode.window.activeTextEditor;
    if (!active) return;
    const fsPath = active.document.uri.fsPath;
    if (!blame.annotatedFiles.has(fsPath)) {
      blame.clearHeat(active);
      return;
    }
    blame.invalidateFile(fsPath);
    blame.annotatedFiles.delete(fsPath);
    active.setDecorations(blame.gutterDeco, []);
    blame.clearHeat(active);
    await blame.toggleAnnotateFile(active);
  });
  reg('ideaGit.blameToggle', () => {
    const on = blame.toggleInline();
    vscode.window.showInformationMessage(`行内 Git Blame 已${on ? '开启' : '关闭'}。`);
  });
  reg('ideaGit.annotateFile', async () => {
    await blame.toggleAnnotateFile(vscode.window.activeTextEditor);
  });
  reg('ideaGit.annotatePreviousRevision', async (arg) => {
    if (!arg?.fsPath || !arg?.rev) return;
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(arg.fsPath));
    const ed = await vscode.window.showTextDocument(doc);
    await blame.toggleAnnotateFile(ed, arg.rev);
  });

  /* ──────────────────────── Commit, Partial Commit & Multi-Changelist ──────────────────────── */

  reg('ideaGit.commit', () => vscode.commands.executeCommand('ideaGit.commitDialog'));
  reg('ideaGit.commitAmend', () => vscode.commands.executeCommand('ideaGit.commitDialog'));
  reg('ideaGit.commitAndPush', () => vscode.commands.executeCommand('ideaGit.commitDialog'));
  reg('ideaGit.amendToggle', () => vscode.commands.executeCommand('ideaGit.commitDialog'));
  reg('ideaGit.generateCommitMessage', () => commitPanel.triggerAiGenerateFromCommand());

  reg('ideaGit.commitPartial', async (arg) => {
    const f = await requireRepoForFile(arg);
    if (!f) return;
    await openPartialCommitDialog(f.repo, f.relPath);
  });

  reg('ideaGit.changelistNew', async () => {
    const name = await vscode.window.showInputBox({ prompt: '新建 Changelist 名称（如 Feature A / Hotfix）' });
    if (!name || !name.trim()) return;
    const comment = (await vscode.window.showInputBox({ prompt: '可选说明（提交时可作为默认注释）' })) || '';
    const active = await vscode.window.showQuickPick(['设为 Active Changelist', '仅创建（保持当前 Active）'], { placeHolder: '是否设为当前活动 Changelist？' });
    ctx.createChangelist(name, comment, active === '设为 Active Changelist');
    commitPanel.refresh(true);
  });
  reg('ideaGit.changelistSetActive', async () => {
    const cl = ctx.getChangelists();
    const pick = await vscode.window.showQuickPick(
      cl.lists.map((l) => ({ label: l.name, description: l.id === cl.activeId ? '当前 Active' : l.comment, id: l.id })),
      { placeHolder: '选择 Active Changelist' }
    );
    if (pick) {
      ctx.setActiveChangelist(pick.id);
      commitPanel.refresh(true);
    }
  });
  reg('ideaGit.changelistMoveTo', async (arg) => {
    const f = await requireRepoForFile(arg);
    if (!f) return;
    const cl = ctx.getChangelists();
    const items = [
      ...cl.lists.map((l) => ({ label: l.name, description: l.id === cl.activeId ? 'Active' : '', id: l.id })),
      { label: '$(plus) New Changelist…', id: '__NEW__' },
    ];
    const pick = await vscode.window.showQuickPick(items, { placeHolder: `将 ${f.relPath} 移动到哪个 Changelist？` });
    if (!pick) return;
    let targetId = pick.id;
    if (targetId === '__NEW__') {
      const name = await vscode.window.showInputBox({ prompt: '新 Changelist 名称' });
      if (!name || !name.trim()) return;
      targetId = ctx.createChangelist(name, '', false).id;
    }
    ctx.moveFilesToChangelist(f.repo.root, [f.relPath], targetId);
    commitPanel.refresh(true);
  });
  reg('ideaGit.changelistRename', async () => {
    const cl = ctx.getChangelists();
    const pick = await vscode.window.showQuickPick(cl.lists.map((l) => ({ label: l.name, id: l.id })), { placeHolder: '选择要重命名的 Changelist' });
    if (!pick) return;
    const next = await vscode.window.showInputBox({ prompt: '新名称', value: pick.label });
    if (next && next.trim()) {
      ctx.renameChangelist(pick.id, next);
      commitPanel.refresh(true);
    }
  });
  reg('ideaGit.changelistDelete', async () => {
    const cl = ctx.getChangelists();
    const deletable = cl.lists.filter((l) => l.id !== DEFAULT_CL_ID);
    if (!deletable.length) {
      vscode.window.showInformationMessage('默认 Changelist 不可删除，暂无自定义 Changelist。');
      return;
    }
    const pick = await vscode.window.showQuickPick(deletable.map((l) => ({ label: l.name, id: l.id })), { placeHolder: '选择要删除的 Changelist（其文件会归回默认 Changes）' });
    if (pick) {
      ctx.deleteChangelist(pick.id);
      commitPanel.refresh(true);
    }
  });

  /* ──────────────────────── Sync: Push / Pull / Fetch / Update Project ──────────────────────── */

  reg('ideaGit.pushDialog', async (arg) => {
    const repo = await pickRepo(arg);
    if (repo) await openPushDialog(ctx, repo, arg?.sha || '');
  });
  reg('ideaGit.push', async (arg) => {
    const repo = await pickRepo(arg);
    if (repo) await openPushDialog(ctx, repo);
  });
  reg('ideaGit.pushCurrent', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    await actions.pushRepo(repo, { setUpstreamFlag: !repo.state.upstream });
    vscode.window.showInformationMessage(`已推送 ${repo.displayName || repo.name} (${repo.state.branch})。`);
  });
  reg('ideaGit.forcePush', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    if (getConfig('confirmForcePush', true)) {
      const ok = await vscode.window.showWarningMessage(`确认对 ${repo.state.branch} 执行 Force Push (--force-with-lease)？`, { modal: true }, 'Force Push');
      if (ok !== 'Force Push') return;
    }
    await actions.pushRepo(repo, { forceWithLease: true });
    vscode.window.showInformationMessage(`Force Push 已完成 (${repo.state.branch})。`);
  });
  reg('ideaGit.pushTags', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    await actions.pushRepo(repo, { pushTags: 'all' });
    vscode.window.showInformationMessage('已推送所有标签。');
  });
  reg('ideaGit.fetch', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    await actions.fetchRepo(repo);
    vscode.window.showInformationMessage(`Fetch 完成：${repo.displayName || repo.name}`);
  });
  reg('ideaGit.fetchAllRepos', async () => {
    await Promise.all(ctx.repos.map((r) => actions.fetchRepo(r)));
    vscode.window.showInformationMessage(`已 Fetch 全部 ${ctx.repos.length} 个仓库。`);
  });
  reg('ideaGit.pull', async (arg) => {
    const repo = await pickRepo(arg);
    if (repo) await actions.pullRepo(repo, { rebase: false });
  });
  reg('ideaGit.pullRebase', async (arg) => {
    const repo = await pickRepo(arg);
    if (repo) await actions.pullRepo(repo, { rebase: true });
  });
  reg('ideaGit.pullDialog', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const mode = await vscode.window.showQuickPick(
      [
        { label: 'Pull (Merge)', rebase: false },
        { label: 'Pull (Rebase + Autostash)', rebase: true },
      ],
      { placeHolder: `Pull — ${repo.displayName || repo.name} (${repo.state.branch})` }
    );
    if (mode) await actions.pullRepo(repo, { rebase: mode.rebase, autostash: true });
  });
  reg('ideaGit.updateProject', async () => {
    let method = getConfig('updateMethod', 'ask');
    if (method === 'ask') {
      const pick = await vscode.window.showQuickPick(
        [
          { label: 'Merge the incoming changes into the current branch', val: 'merge' },
          { label: 'Rebase the current branch on top of the incoming changes', val: 'rebase' },
        ],
        { placeHolder: 'Update Project (Ctrl+T) — 选择更新方式' }
      );
      if (!pick) return;
      method = pick.val;
    }
    for (const r of ctx.repos) {
      await actions.fetchRepo(r);
      if (r.state.upstream) {
        await actions.pullRepo(r, { rebase: method === 'rebase', autostash: true });
      }
    }
    vscode.window.showInformationMessage(`Update Project (${method}) 已完成。`);
  });

  /* ──────────────────────── Branches, Remotes & Worktrees ──────────────────────── */

  reg('ideaGit.branchCheckout', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    let b = arg?.branch;
    if (!b) {
      const all = [...repo.state.refs.local, ...repo.state.refs.remote];
      const pick = await vscode.window.showQuickPick(all.map((x) => ({ label: x.name, description: x.kind, branch: x })), { placeHolder: '选择要切换的分支' });
      if (!pick) return;
      b = pick.branch;
    }
    await doSmartCheckout(repo, b.name, b.kind === 'remote');
  });
  reg('ideaGit.branchCheckoutAndRebase', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo || !arg?.branch) return;
    await actions.checkoutAndRebaseOntoCurrent(repo, arg.branch.name, arg.branch.kind === 'remote');
    vscode.window.showInformationMessage(`已切换并变基到原分支。`);
  });
  reg('ideaGit.branchCreate', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const startPoint = arg?.branch?.name || arg?.sha || undefined;
    const name = await vscode.window.showInputBox({ prompt: `新建分支名称${startPoint ? ` (基于 ${startPoint})` : ''}` });
    if (!name || !name.trim()) return;
    await actions.createBranch(repo, name.trim(), startPoint, true);
    vscode.window.showInformationMessage(`已创建并切换到分支 ${name.trim()}`);
  });
  reg('ideaGit.resetHeadDialog', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const mode = await vscode.window.showQuickPick(
      ['Soft', 'Mixed', 'Keep', 'Hard'].map((label) => ({ label: label + ' Reset', value: label.toLowerCase() })),
      { placeHolder: 'Reset HEAD — choose reset mode' }
    );
    if (!mode) return;
    const target = await vscode.window.showInputBox({ prompt: 'Target ref (commit, branch or tag)', value: arg?.sha || 'HEAD~1' });
    if (!target) return;
    if (mode.value === 'hard') {
      const confirm = await vscode.window.showWarningMessage(`Hard reset ${repo.displayName || repo.name} to ${target}? Uncommitted changes will be lost.`, { modal: true }, 'Hard Reset');
      if (confirm !== 'Hard Reset') return;
    }
    await actions.resetBranch(repo, target, mode.value);
    await repo.refresh();
  });
  reg('ideaGit.cloneRepo', async () => {
    const url = await vscode.window.showInputBox({ prompt: 'Git repository URL', placeHolder: 'https://github.com/user/repo.git' });
    if (!url) return;
    const target = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false, openLabel: 'Clone into this directory' });
    if (!target?.length) return;
    const folderName = path.basename(url.replace(/[\\/]+$/, '').replace(/\.git$/, '')) || 'repository';
    const destination = path.join(target[0].fsPath, folderName);
    await runGit(target[0].fsPath, ['clone', url, destination]);
    const open = await vscode.window.showInformationMessage(`Cloned ${folderName}. Open the repository?`, 'Open', 'Open in New Window');
    if (open) await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(destination), { forceNewWindow: open === 'Open in New Window' });
  });
  reg('ideaGit.branchDelete', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const bName = arg?.branch?.name || (await vscode.window.showQuickPick(repo.state.refs.local.filter((b) => !b.isCurrent).map((b) => b.name), { placeHolder: '选择要删除的本地分支' }));
    if (!bName) return;
    try {
      await actions.deleteBranch(repo, bName, false);
    } catch (err) {
      const force = await vscode.window.showWarningMessage(`分支 ${bName} 尚未完全合并，是否强制删除 (-D)？\n${err.message}`, { modal: true }, 'Force Delete');
      if (force === 'Force Delete') await actions.deleteBranch(repo, bName, true);
    }
  });
  reg('ideaGit.branchRename', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const oldName = arg?.branch?.name || repo.state.branch;
    const newName = await vscode.window.showInputBox({ prompt: `重命名分支 ${oldName}`, value: oldName });
    if (newName && newName.trim() && newName.trim() !== oldName) {
      await actions.renameBranch(repo, oldName, newName.trim());
    }
  });
  reg('ideaGit.branchMerge', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const branch = arg?.branch || await pickBranch(repo, `Merge branch into ${repo.state.branch}`);
    if (!branch) return;
    await actions.mergeBranch(repo, branch.name);
    vscode.window.showInformationMessage(`已将 ${branch.name} 合并进 ${repo.state.branch}`);
  });
  reg('ideaGit.branchRebase', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const branch = arg?.branch || await pickBranch(repo, `Rebase ${repo.state.branch} onto`);
    if (!branch) return;
    await actions.rebaseBranch(repo, branch.name, { autostash: true });
    vscode.window.showInformationMessage(`已将 ${repo.state.branch} 变基到 ${branch.name}`);
  });
  reg('ideaGit.branchPullMerge', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo || !arg?.branch) return;
    const [remote, ...rest] = arg.branch.name.split('/');
    await actions.pullRepo(repo, { rebase: false, remote, branch: rest.join('/') });
  });
  reg('ideaGit.branchPullRebase', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo || !arg?.branch) return;
    const [remote, ...rest] = arg.branch.name.split('/');
    await actions.pullRepo(repo, { rebase: true, autostash: true, remote, branch: rest.join('/') });
  });
  reg('ideaGit.branchCompare', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo || !arg?.branch) return;
    const files = await repo.getDiffBetweenRefs(repo.state.branch || 'HEAD', arg.branch.name);
    if (!files.length) {
      vscode.window.showInformationMessage(getMessages().compareNoDiff.replace('{a}', repo.state.branch || 'HEAD').replace('{b}', arg.branch.name));
      return;
    }
    await openCompareView(repo, repo.state.branch || 'HEAD', arg.branch.name);
  });
  reg('ideaGit.compareVersions', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    let shas = (arg?.shas || []).filter((x) => /^[0-9a-f]{7,40}$/i.test(x));
    if (shas.length !== 2 && arg?.sha && !shas.includes(arg.sha)) shas.push(arg.sha);
    if (shas.length !== 2) {
      const commits = await repo.getLog({ maxCount: 200, graph: false });
      const picks = await vscode.window.showQuickPick(
        commits.map((c) => ({ label: `${shortSha(c.sha)} ${c.subject}`, description: c.commitDate, sha: c.sha })),
        { canPickMany: true, placeHolder: getMessages().compareSelectTwo }
      );
      if (!picks || picks.length !== 2) {
        vscode.window.showInformationMessage(getMessages().compareNeedTwo);
        return;
      }
      shas = picks.map((p) => p.sha);
    }
    const ordered = await sortShasByDate(repo, shas);
    await openCompareView(repo, ordered[0], ordered[1]);
  });
  reg('ideaGit.revertSelectedChanges', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo || !arg?.sha || !arg?.file) return;
    const relPath = typeof arg.file === 'string' ? arg.file : arg.file.path;
    const ok = await vscode.window.showWarningMessage(
      getMessages().revertFileConfirm.replace('{sha}', shortSha(arg.sha)).replace('{file}', relPath),
      { modal: true },
      getMessages().ctxRevertSelectedChanges
    );
    if (ok === getMessages().ctxRevertSelectedChanges) await actions.revertCommitFile(repo, arg.sha, relPath);
  });
  reg('ideaGit.branchDiffWorkingTree', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo || !arg?.branch) return;
    const files = await repo.getDiffWithWorkingTree(arg.branch.name);
    if (!files.length) {
      vscode.window.showInformationMessage(`当前工作区与 ${arg.branch.name} 无差异。`);
      return;
    }
    const pick = await vscode.window.showQuickPick(
      files.map((f) => ({ label: `[${f.status}] ${f.path}`, file: f })),
      { placeHolder: `Diff ${arg.branch.name} ↔ Working Tree (${files.length} files)` }
    );
    if (!pick) return;
    const act = await vscode.window.showQuickPick(['Show Diff', `Get '${pick.file.path}' from ${arg.branch.name}`], { placeHolder: pick.file.path });
    if (act === 'Show Diff') {
      await vscode.commands.executeCommand(
        'vscode.diff',
        makeBlobUri(repo.root, arg.branch.name, pick.file.path),
        vscode.Uri.file(path.join(repo.root, pick.file.path)),
        `${path.basename(pick.file.path)} (${arg.branch.name} ↔ Working Tree)`
      );
    } else if (act) {
      await actions.getFileFromBranch(repo, arg.branch.name, pick.file.path);
      vscode.window.showInformationMessage(`已从 ${arg.branch.name} 获取 ${pick.file.path}`);
    }
  });
  reg('ideaGit.branchGetFile', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const ref = arg?.ref || arg?.branch?.name;
    if (!ref) return;
    let relPath = arg?.relPath;
    if (!relPath) {
      const files = await repo.getDiffWithWorkingTree(ref);
      const pick = await vscode.window.showQuickPick(files.map((f) => f.path), { placeHolder: `选择从 ${ref} 获取的文件` });
      if (!pick) return;
      relPath = pick;
    }
    await actions.getFileFromBranch(repo, ref, relPath);
    vscode.window.showInformationMessage(`已从 ${ref} 获取文件 ${relPath}`);
  });
  reg('ideaGit.branchUpdate', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const name = arg?.branch?.name || repo.state.branch;
    await actions.updateBranchFastForward(repo, name);
    vscode.window.showInformationMessage(`分支 ${name} 已快进更新。`);
  });
  reg('ideaGit.branchSetUpstream', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const name = arg?.branch?.name || repo.state.branch;
    const pick = await vscode.window.showQuickPick(repo.state.refs.remote.map((r) => r.name), { placeHolder: `为 ${name} 选择上游远端分支` });
    if (pick) await actions.setUpstream(repo, name, pick);
  });
  reg('ideaGit.branchToggleFavorite', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo || !arg?.branch) return;
    const fav = ctx.toggleFavoriteBranch(repo.root, arg.branch.name);
    branchesProvider.refresh();
    vscode.window.showInformationMessage(`${arg.branch.name} 已${fav ? '加入' : '移出'}收藏 ★`);
  });
  reg('ideaGit.branchCopyName', async (arg) => {
    if (arg?.branch?.name) await vscode.env.clipboard.writeText(arg.branch.name);
  });
  reg('ideaGit.branchShowLog', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    await logManager.openTab(repo, arg?.branch?.name || '__ALL__');
  });
  reg('ideaGit.showIncomingOutgoing', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const [inc, out] = await Promise.all([repo.getIncomingCommits(), repo.getOutgoingCommits()]);
    vscode.window.showInformationMessage(`${repo.displayName || repo.name} (${repo.state.branch}): Incoming ↓${inc.length} / Outgoing ↑${out.length}`);
  });

  reg('ideaGit.remotesManage', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const remotes = await repo.getRemotes();
    const pick = await vscode.window.showQuickPick(
      [
        { label: '$(plus) Add Remote…', act: 'add' },
        ...remotes.map((r) => ({ label: `$(cloud) ${r.name}`, description: r.fetchUrl, remote: r, act: 'edit' })),
      ],
      { placeHolder: `Manage Remotes — ${repo.displayName || repo.name}` }
    );
    if (!pick) return;
    if (pick.act === 'add') {
      const name = await vscode.window.showInputBox({ prompt: 'Remote 名称（如 upstream）' });
      if (!name) return;
      const url = await vscode.window.showInputBox({ prompt: 'Remote URL' });
      if (url) await actions.addRemote(repo, name.trim(), url.trim());
    } else if (pick.remote) {
      const sub = await vscode.window.showQuickPick(['Edit URL…', 'Remove Remote'], { placeHolder: pick.remote.name });
      if (sub === 'Edit URL…') {
        const url = await vscode.window.showInputBox({ prompt: '新 URL', value: pick.remote.fetchUrl });
        if (url) await actions.setRemoteUrl(repo, pick.remote.name, url.trim());
      } else if (sub === 'Remove Remote') {
        await actions.removeRemote(repo, pick.remote.name);
      }
    }
  });

  reg('ideaGit.worktreeManage', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const wts = await repo.getWorktrees();
    const pick = await vscode.window.showQuickPick(
      [
        { label: '$(plus) Add New Worktree…', act: 'add' },
        ...wts.map((w) => ({ label: `$(folder-library) ${w.branch || '(detached)'}`, description: w.path, wt: w, act: 'open' })),
      ],
      { placeHolder: `Git Worktrees — ${repo.displayName || repo.name}` }
    );
    if (!pick) return;
    if (pick.act === 'add') {
      const br = await vscode.window.showInputBox({ prompt: 'Worktree 分支名（不存在将自动新建）' });
      if (!br) return;
      const dir = await vscode.window.showInputBox({
        prompt: 'Worktree 目录路径',
        value: path.join(path.dirname(repo.root), `${repo.name}-${br.replace(/[^\w.-]/g, '-')}`),
      });
      if (!dir) return;
      const exists = repo.state.refs.local.some((b) => b.name === br.trim());
      await actions.addWorktree(repo, dir.trim(), br.trim(), !exists);
      vscode.window.showInformationMessage(`已创建 Worktree: ${dir.trim()}`);
    } else if (pick.wt) {
      const sub = await vscode.window.showQuickPick(['Open in New Window', 'Remove Worktree'], { placeHolder: pick.wt.path });
      if (sub === 'Open in New Window') {
        await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(pick.wt.path), true);
      } else if (sub === 'Remove Worktree') {
        await actions.removeWorktree(repo, pick.wt.path);
      }
    }
  });

  /* ──────────────────────── Git Log & History Editing ──────────────────────── */

  reg('ideaGit.openLogTab', async (arg) => {
    const repo = await pickRepo(arg);
    if (repo) await logManager.openTab(repo, '__ALL__');
  });
  reg('ideaGit.logFilterBranch', async (arg) => {
    const name = arg?.branch?.name;
    if (!name) return;
    const repo = arg?.repo || ctx.activeRepo || ctx.repos[0];
    if (!repo) return;
    ctx.setActiveRepo(repo);
    applyLogFilter({ branch: `${repo.root}::${name}` });
  });
  reg('ideaGit.logSearch', async () => {
    const text = await vscode.window.showInputBox({ prompt: getMessages().logSearchPrompt, value: sidebarLog?.filter?.text || panelLog?.filter?.text || '' });
    if (text !== undefined) applyLogFilter({ text });
  });
  reg('ideaGit.logFilter', async () => {
    const author = await vscode.window.showInputBox({ prompt: getMessages().logAuthorFilterPrompt, value: sidebarLog?.filter?.author || panelLog?.filter?.author || '' });
    if (author !== undefined) applyLogFilter({ author });
  });
  reg('ideaGit.logClearFilter', () => {
    for (const target of logTargets()) target.clearFilter();
  });
  reg('ideaGit.logLoadMore', () => refreshLogs());

  reg('ideaGit.commitShowDetails', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo || !arg?.sha) return;
    await logManager.openTab(repo, '__ALL__', { text: arg.sha });
  });
  reg('ideaGit.commitCopySha', async (arg) => {
    if (arg?.sha) await vscode.env.clipboard.writeText(arg.sha);
  });
  reg('ideaGit.commitBrowseFiles', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo || !arg?.sha) return;
    const files = await repo.getCommitFiles(arg.sha);
    const pick = await vscode.window.showQuickPick(files.map((f) => ({ label: `[${f.status}] ${f.path}`, file: f })), { placeHolder: `Changed Files (${shortSha(arg.sha)})` });
    if (pick) await vscode.commands.executeCommand('ideaGit.diffCommitFile', { repo, sha: arg.sha, file: pick.file });
  });
  reg('ideaGit.commitCherryPick', async (arg) => {
    const repo = await pickRepo(arg);
    const shas = arg?.shas?.length ? arg.shas : arg?.sha ? [arg.sha] : [];
    if (!repo || !shas.length) return;
    await actions.cherryPick(repo, shas);
    vscode.window.showInformationMessage(`Cherry-Pick 完成 (${shas.length} 个提交)。`);
  });
  reg('ideaGit.commitCherryPickNoCommit', async (arg) => {
    const repo = await pickRepo(arg);
    const shas = arg?.shas?.length ? arg.shas : arg?.sha ? [arg.sha] : [];
    if (!repo || !shas.length) return;
    await actions.cherryPick(repo, shas, { noCommit: true });
    vscode.window.showInformationMessage('已将提交改动应用到当前 Changelist（未自动提交）。');
  });
  reg('ideaGit.commitCherryPickFiles', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo || !arg?.sha || !arg?.paths?.length) return;
    await actions.cherryPickFiles(repo, arg.sha, arg.paths);
    vscode.window.showInformationMessage(`已拣选 ${arg.paths.length} 个文件的改动到工作区。`);
  });
  reg('ideaGit.commitRevert', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo || !arg?.sha) return;
    await actions.revertCommit(repo, arg.sha);
    vscode.window.showInformationMessage(`已 Revert 提交 ${shortSha(arg.sha)}`);
  });
  reg('ideaGit.commitUndo', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const ok = await vscode.window.showWarningMessage('Undo Commit 将撤回最近一次提交并将改动保留在当前 Changelist 中，确认继续？', { modal: true }, 'Undo Commit');
    if (ok !== 'Undo Commit') return;
    const oldMsg = await actions.undoLastCommit(repo, arg?.sha || 'HEAD');
    commitPanel.focusCommitBox(oldMsg);
    vscode.window.showInformationMessage('已撤回最近提交，原提交说明已恢复到 Commit 输入框。');
  });
  reg('ideaGit.commitReword', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo || !arg?.sha) return;
    const current = await repo.getCommitBody(arg.sha);
    const next = await vscode.window.showInputBox({ prompt: `修改提交 ${shortSha(arg.sha)} 的说明 (Reword)`, value: current });
    if (next && next.trim()) {
      await actions.rewordCommit(repo, arg.sha, next.trim());
      vscode.window.showInformationMessage('提交说明已更新。');
    }
  });
  reg('ideaGit.commitDrop', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo || !arg?.sha) return;
    const ok = await vscode.window.showWarningMessage(`确认从历史中 Drop 提交 ${shortSha(arg.sha)}？这会改写分支历史。`, { modal: true }, 'Drop Commit');
    if (ok !== 'Drop Commit') return;
    await actions.dropCommit(repo, arg.sha);
    vscode.window.showInformationMessage(`已删除提交 ${shortSha(arg.sha)}`);
  });
  reg('ideaGit.commitFixup', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo || !arg?.sha) return;
    await actions.commitChangelist(repo, { message: '', files: [], amend: true, amendTargetSha: arg.sha });
  });
  reg('ideaGit.commitSquash', async (arg) => {
    const repo = await pickRepo(arg);
    const shas = arg?.shas || [];
    if (!repo || shas.length < 2) return;
    const ordered = await sortShasByDate(repo, shas);
    const defaultMsg = await repo.getCommitBody(ordered[0]);
    const msg = await vscode.window.showInputBox({ prompt: `合并 ${shas.length} 个提交 (Squash) — 输入合并后的提交说明`, value: defaultMsg });
    if (!msg || !msg.trim()) return;
    await actions.squashCommits(repo, ordered, msg.trim());
    vscode.window.showInformationMessage(`已将 ${shas.length} 个提交合并为一条。`);
  });
  reg('ideaGit.commitPushUpTo', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo || !arg?.sha) return;
    await openPushDialog(ctx, repo, arg.sha);
  });
  reg('ideaGit.commitCreateBranch', (arg) => vscode.commands.executeCommand('ideaGit.branchCreate', arg));
  reg('ideaGit.commitCreateTag', (arg) => vscode.commands.executeCommand('ideaGit.tagCreate', arg));
  reg('ideaGit.commitResetSoft', async (arg) => {
    const repo = await pickRepo(arg);
    if (repo && arg?.sha) await actions.resetBranch(repo, arg.sha, 'soft');
  });
  reg('ideaGit.commitResetMixed', async (arg) => {
    const repo = await pickRepo(arg);
    if (repo && arg?.sha) await actions.resetBranch(repo, arg.sha, 'mixed');
  });
  reg('ideaGit.commitResetKeep', async (arg) => {
    const repo = await pickRepo(arg);
    if (repo && arg?.sha) await actions.resetBranch(repo, arg.sha, 'keep');
  });
  reg('ideaGit.commitResetHard', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo || !arg?.sha) return;
    const typed = await vscode.window.showInputBox({
      prompt: `危险操作：Hard Reset 将永久丢弃未提交改动！请输入当前分支名 "${repo.state.branch}" 确认`,
    });
    if (typed === repo.state.branch) {
      await actions.resetBranch(repo, arg.sha, 'hard');
      vscode.window.showInformationMessage(`已 Hard Reset 到 ${shortSha(arg.sha)}`);
    }
  });

  /* ──────────────────────── Tags, Shelf, Patches ──────────────────────── */

  reg('ideaGit.tagCreate', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const name = await vscode.window.showInputBox({ prompt: '新标签名（如 v1.0.0）' });
    if (!name || !name.trim()) return;
    const msg = (await vscode.window.showInputBox({ prompt: '可选附注说明（留空创建轻量标签）' })) || '';
    await actions.createTag(repo, name.trim(), arg?.sha || undefined, msg.trim());
  });
  reg('ideaGit.tagDelete', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const name = arg?.branch?.name || (await vscode.window.showQuickPick(repo.state.refs.tags
          .slice()
          .sort((a, b) => tagVersionCompare(a.name, b.name))
          .map((t) => t.name), { placeHolder: '选择要删除的标签' }));
    if (name) await actions.deleteTag(repo, name);
  });
  reg('ideaGit.tagCheckout', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const name = arg?.branch?.name || (await vscode.window.showQuickPick(repo.state.refs.tags
          .slice()
          .sort((a, b) => tagVersionCompare(a.name, b.name))
          .map((t) => t.name), { placeHolder: '选择要检出的标签' }));
    if (name) await doSmartCheckout(repo, name, false);
  });

  reg('ideaGit.stashPush', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    // Only an explicit file target (right-click / tree view) limits the stash;
    // the command palette always stashes the whole working tree.
    const isUri = Boolean(vscode.Uri) && arg instanceof vscode.Uri;
    const f = (arg && (isUri || (arg.repoRoot && arg.relPath))) ? await resolveActiveFile(arg) : null;
    const msg = await vscode.window.showInputBox({ prompt: 'Stash Changes (Git Stash) — 输入描述（可选）' });
    if (msg === undefined) return;
    await actions.stashPush(repo, msg, f ? [f.relPath] : []);
  });
  reg('ideaGit.stashFromBranch', async (arg) => {
    const repo = await pickRepo(arg?.branch?.repoRoot ? { repoRoot: arg.branch.repoRoot } : arg);
    if (!repo) return;
    const msg = await vscode.window.showInputBox({ prompt: 'Stash Changes (Git Stash) — 输入描述（可选）' });
    if (msg === undefined) return;
    // A branch belongs to a repository, so the whole working tree of that
    // repository is stashed instead of the file currently open in the editor.
    await actions.stashPush(repo, msg, []);
  });
  reg('ideaGit.stashApply', async (arg) => {
    if (arg?.repo && arg?.stash) await actions.stashApply(arg.repo, arg.stash.ref, false);
  });
  reg('ideaGit.stashPop', async (arg) => {
    if (arg?.repo && arg?.stash) await actions.stashApply(arg.repo, arg.stash.ref, true);
  });
  reg('ideaGit.stashDrop', async (arg) => {
    if (!arg?.repo || !arg?.stash) return;
    const ok = await vscode.window.showWarningMessage(`删除 Shelf 条目 ${arg.stash.ref}？`, { modal: true }, 'Delete');
    if (ok === 'Delete') await actions.stashDrop(arg.repo, arg.stash.ref);
  });
  reg('ideaGit.stashDiff', async (arg) => {
    if (!arg?.repo || !arg?.stash) return;
    const files = await arg.repo.getStashFiles(arg.stash.ref);
    const pick = await vscode.window.showQuickPick(files.map((f) => ({ label: `[${f.status}] ${f.path}`, file: f })), { placeHolder: arg.stash.message || arg.stash.ref });
    if (pick) await vscode.commands.executeCommand('ideaGit.diffStashFile', { repo: arg.repo, stash: arg.stash, file: pick.file });
  });
  reg('ideaGit.unshelvePick', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const separator = (label) => (vscode.QuickPickItemKind
      ? { label, kind: vscode.QuickPickItemKind.Separator }
      : { label, description: '────────', isSeparator: true });
    const shelfItems = shelfStore.readEntries(repo).map((entry) => ({
      label: `$(archive) ${entry.name}`,
      description: `Shelf · ${new Date(entry.createdAt).toISOString().slice(0, 10)}`,
      kind: 'shelf',
      entry,
    }));
    const stashItems = (repo.state.stashes || []).map((s) => ({
      label: `$(git-stash) ${s.message || s.ref}`,
      description: `Git Stash · ${s.ref}`,
      kind: 'stash',
      stash: s,
    }));
    const items = shelfItems.length
      ? [separator('Shelf（补丁搁置）'), ...shelfItems]
      : [];
    if (stashItems.length) items.push(separator('Git Stash（标准暂存）'), ...stashItems);
    if (!items.length) {
      vscode.window.showInformationMessage('Shelf 与 Stash 均为空。');
      return;
    }
    const pick = await vscode.window.showQuickPick(items, { placeHolder: '选择要恢复的条目（Shelf = 补丁搁置，Stash = Git 标准暂存）' });
    if (!pick) return;
    const isSeparator = vscode.QuickPickItemKind ? pick.kind === vscode.QuickPickItemKind.Separator : false;
    if (pick.isSeparator || isSeparator) return;
    const mode = await vscode.window.showQuickPick(['Unshelve（保留条目）', 'Unshelve 并移除条目'], { placeHolder: pick.label });
    if (!mode) return;
    const remove = mode.includes('移除');
    if (pick.kind === 'shelf') await shelfStore.unshelve(repo, pick.entry.id, remove);
    else await actions.stashApply(repo, pick.stash.ref, remove);
  });
  reg('ideaGit.shelfUnshelve', async (arg) => {
    if (!arg?.repo || !arg?.entry) return;
    await shelfStore.unshelve(arg.repo, arg.entry.id, false);
  });
  reg('ideaGit.shelfUnshelveRemove', async (arg) => {
    if (!arg?.repo || !arg?.entry) return;
    await shelfStore.unshelve(arg.repo, arg.entry.id, true);
  });
  reg('ideaGit.shelfDrop', async (arg) => {
    if (!arg?.repo || !arg?.entry) return;
    const ok = await vscode.window.showWarningMessage(`删除 Shelf 条目 ${arg.entry.name}？`, { modal: true }, 'Delete');
    if (ok === 'Delete') shelfStore.drop(arg.repo, arg.entry.id);
  });
  reg('ideaGit.shelfDiffFile', async (arg) => {
    if (!arg?.repo || !arg?.entry || !arg?.file) return;
    const patch = fs.readFileSync(path.join(shelfStore.shelfDir(arg.repo), arg.entry.patchName), 'utf8');
    const filtered = shelfStore.filterPatchByFile(patch, arg.file.path);
    const doc = await vscode.workspace.openTextDocument({ content: filtered || patch, language: 'diff' });
    await vscode.window.showTextDocument(doc, { preview: true });
  });

  reg('ideaGit.patchCreate', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(repo.root, 'changes.patch')),
      filters: { Patch: ['patch', 'diff'] },
    });
    if (!uri) return;
    const paths = (arg?.files || []).map((f) => f.relPath);
    await actions.createPatch(repo, uri.fsPath, { paths, stashRef: arg?.stash?.ref || '' });
    vscode.window.showInformationMessage(`Patch 已导出到 ${uri.fsPath}`);
  });
  reg('ideaGit.patchApply', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const uris = await vscode.window.showOpenDialog({ canSelectMany: false, filters: { Patch: ['patch', 'diff'] } });
    if (!uris || !uris.length) return;
    await actions.applyPatch(repo, uris[0].fsPath);
    vscode.window.showInformationMessage('Patch 已成功应用到工作区。');
  });
  reg('ideaGit.patchImportToShelf', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const uris = await vscode.window.showOpenDialog({ canSelectMany: false, filters: { Patch: ['patch', 'diff'] } });
    if (!uris || !uris.length) return;
    await actions.importPatchToShelf(repo, uris[0].fsPath);
    vscode.window.showInformationMessage('Patch 已导入到 Shelf。');
  });

  /* ──────────────────────── Rebase / Merge / Conflicts ──────────────────────── */

  reg('ideaGit.rebaseInteractive', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    await openInteractiveRebaseDialog(repo, arg?.sha || '');
  });
  reg('ideaGit.rebaseContinue', async (arg) => { const r = await pickRepo(arg); if (r) await actions.continueOperation(r); });
  reg('ideaGit.rebaseSkip', async (arg) => { const r = await pickRepo(arg); if (r) await actions.skipOperation(r); });
  reg('ideaGit.rebaseAbort', async (arg) => { const r = await pickRepo(arg); if (r) await actions.abortOperation(r); });
  reg('ideaGit.mergeContinue', async (arg) => { const r = await pickRepo(arg); if (r) await actions.continueOperation(r); });
  reg('ideaGit.mergeAbort', async (arg) => { const r = await pickRepo(arg); if (r) await actions.abortOperation(r); });

  reg('ideaGit.operationMenu', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const op = repo.state.operation;
    if (op === 'none') {
      vscode.window.showInformationMessage('当前没有进行中的 Rebase / Merge / Cherry-Pick 操作。');
      return;
    }
    const pick = await vscode.window.showQuickPick(['Continue', 'Skip', 'Abort', 'Resolve Conflicts…'], { placeHolder: `当前操作：${op}` });
    if (pick === 'Continue') await actions.continueOperation(repo);
    else if (pick === 'Skip') await actions.skipOperation(repo);
    else if (pick === 'Abort') await actions.abortOperation(repo);
    else if (pick === 'Resolve Conflicts…') await vscode.commands.executeCommand('ideaGit.resolveConflicts', { repo });
  });

  const openMergeEditor = async (repo, relPath) => {
    const uri = vscode.Uri.file(path.join(repo.root, relPath));
    await vscode.window.showTextDocument(uri, { preview: false });
    await vscode.commands.executeCommand('setContext', 'mergeEditorAvailable', true);
    let opened = false;
    try {
      await vscode.commands.executeCommand('git.openMergeEditor', uri);
      opened = vscode.window.tabGroups.all.some((group) =>
        group.tabs.some((tab) => {
          const input = tab.input;
          if (!input) return false;
          return input.uri?.scheme === 'merge-editor' || input.modified?.scheme === 'merge-editor' || input.original?.scheme === 'merge-editor';
        })
      );
    } catch {
      opened = false;
    }
    if (!opened) {
      const base = makeBlobUri(repo.root, ':1', relPath);
      const ours = makeBlobUri(repo.root, ':2', relPath);
      const theirs = makeBlobUri(repo.root, ':3', relPath);
      await vscode.commands.executeCommand('vscode.diff', base, ours, `${path.basename(relPath)} (Base ↔ Ours)`);
      await vscode.commands.executeCommand('vscode.diff', ours, theirs, `${path.basename(relPath)} (Ours ↔ Theirs)`);
    }
    return opened;
  };

  reg('ideaGit.resolveConflicts', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const conflicted = repo.state.entries.filter((e) => e.conflicted);
    if (!conflicted.length) {
      vscode.window.showInformationMessage(getMessages().conflictNone);
      return;
    }
    const pick = await vscode.window.showQuickPick(
      conflicted.map((e) => ({ label: `$(warning) ${e.path}`, entry: e })),
      { placeHolder: `${getMessages().conflictTitle} (${conflicted.length})` }
    );
    if (!pick) return;
    const act = await vscode.window.showQuickPick(
      [
        getMessages().conflictOpenMergeEditor,
        getMessages().conflictAcceptBothSides,
        getMessages().conflictAcceptYours,
        getMessages().conflictAcceptTheirs,
        getMessages().conflictMarkResolved,
      ],
      { placeHolder: pick.entry.path }
    );
    if (!act) {
      await vscode.commands.executeCommand('setContext', 'mergeEditorAvailable', false);
      return;
    }
    try {
      if (act === getMessages().conflictOpenMergeEditor) {
        await openMergeEditor(repo, pick.entry.path);
      } else if (act === getMessages().conflictAcceptBothSides) {
        const uri = vscode.Uri.file(path.join(repo.root, pick.entry.path));
        await vscode.window.showTextDocument(uri, { preview: false });
        await vscode.commands.executeCommand('merge-conflict.accept.all-both', uri);
      } else if (act === getMessages().conflictAcceptYours) {
        await actions.conflictAccept(repo, pick.entry.path, 'ours');
      } else if (act === getMessages().conflictAcceptTheirs) {
        await actions.conflictAccept(repo, pick.entry.path, 'theirs');
      } else if (act === getMessages().conflictMarkResolved) {
        await actions.stageFiles(repo, [pick.entry.path]);
      }
    } finally {
      await vscode.commands.executeCommand('setContext', 'mergeEditorAvailable', false);
    }
  });
  reg('ideaGit.conflictAcceptYours', async (arg) => {
    const f = await requireRepoForFile(arg);
    if (f) await actions.conflictAccept(f.repo, f.relPath, 'ours');
  });
  reg('ideaGit.conflictAcceptTheirs', async (arg) => {
    const f = await requireRepoForFile(arg);
    if (f) await actions.conflictAccept(f.repo, f.relPath, 'theirs');
  });
}

module.exports = {
  registerAllCommands,
};
