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
const { getMessages, t } = require('./i18n');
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
      { placeHolder: t('selectRepo') }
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
      vscode.window.showInformationMessage(t('switchedToBranch', { ref: refName }));
    } catch (err) {
      const msg = String(err.message || '');
      const isDirtyConflict = /overwritten by checkout|commit your changes or stash them|local changes/i.test(msg);
      if (isDirtyConflict && getConfig('smartCheckout', true)) {
        const choice = await vscode.window.showWarningMessage(
          t('smartCheckoutConflict', { ref: refName }),
          { modal: true },
          'Smart Checkout',
          t('smartCheckoutForce')
        );
        if (choice === 'Smart Checkout') {
          const res = await actions.smartCheckout(repo, refName, { createLocalFromRemote: isRemote });
          if (res.hadConflicts) {
            vscode.window.showWarningMessage(t('smartCheckoutRestoreConflicts'));
          } else {
            vscode.window.showInformationMessage(t('smartCheckoutDone', { ref: refName }));
          }
          return;
        }
        if (choice === t('smartCheckoutForce')) {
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
      { placeHolder: t('branchMenuPlaceholder', { branch: b.name }) }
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
    const ans = await vscode.window.showWarningMessage(t('rollbackAllConfirm', { repo: repo.displayName || repo.name }), { modal: true }, 'Rollback All');
    if (ans === 'Rollback All') await actions.discardFiles(repo, repo.state.entries);
  });
  reg('ideaGit.rollbackFile', async (arg) => {
    const f = await requireRepoForFile(arg);
    if (!f) return;
    const ans = await vscode.window.showWarningMessage(t('rollbackFileConfirm', { file: f.relPath }), { modal: true }, 'Rollback');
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
      { placeHolder: t('compareRevisionPlaceholder', { file: f.relPath }) }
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
      vscode.window.showInformationMessage(t('selectCodeForHistory'));
      return;
    }
    const f = await requireRepoForFile(arg);
    if (!f) return;
    if (path.resolve(uri.fsPath) !== path.resolve(f.absPath)) {
      const target = await vscode.workspace.openTextDocument(uri);
      const shown = await vscode.window.showTextDocument(target);
      vscode.window.showInformationMessage(t('historySelectionReopen'));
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
    vscode.window.showInformationMessage(t(on ? 'blameInlineOn' : 'blameInlineOff'));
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
    const name = await vscode.window.showInputBox({ prompt: t('changelistNamePrompt') });
    if (!name || !name.trim()) return;
    const comment = (await vscode.window.showInputBox({ prompt: t('changelistCommentPrompt') })) || '';
    const createOnly = t('changelistCreateOnlyOption');
    const active = await vscode.window.showQuickPick([t('changelistActiveOption'), createOnly], { placeHolder: t('changelistActiveAsk') });
    ctx.createChangelist(name, comment, active === t('changelistActiveOption'));
    commitPanel.refresh(true);
  });
  reg('ideaGit.changelistSetActive', async () => {
    const cl = ctx.getChangelists();
    const pick = await vscode.window.showQuickPick(
      cl.lists.map((l) => ({ label: l.name, description: l.id === cl.activeId ? t('changelistActiveTag') : l.comment, id: l.id })),
      { placeHolder: t('changelistPickActive') }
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
    const pick = await vscode.window.showQuickPick(items, { placeHolder: t('changelistMovePlaceholder', { file: f.relPath }) });
    if (!pick) return;
    let targetId = pick.id;
    if (targetId === '__NEW__') {
      const name = await vscode.window.showInputBox({ prompt: t('changelistNewNamePrompt') });
      if (!name || !name.trim()) return;
      targetId = ctx.createChangelist(name, '', false).id;
    }
    ctx.moveFilesToChangelist(f.repo.root, [f.relPath], targetId);
    commitPanel.refresh(true);
  });
  reg('ideaGit.changelistRename', async () => {
    const cl = ctx.getChangelists();
    const pick = await vscode.window.showQuickPick(cl.lists.map((l) => ({ label: l.name, id: l.id })), { placeHolder: t('changelistRenamePick') });
    if (!pick) return;
    const next = await vscode.window.showInputBox({ prompt: t('changelistNewNameValue'), value: pick.label });
    if (next && next.trim()) {
      ctx.renameChangelist(pick.id, next);
      commitPanel.refresh(true);
    }
  });
  reg('ideaGit.changelistDelete', async () => {
    const cl = ctx.getChangelists();
    const deletable = cl.lists.filter((l) => l.id !== DEFAULT_CL_ID);
    if (!deletable.length) {
      vscode.window.showInformationMessage(t('changelistProtected'));
      return;
    }
    const pick = await vscode.window.showQuickPick(deletable.map((l) => ({ label: l.name, id: l.id })), { placeHolder: t('changelistDeletePick') });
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
    vscode.window.showInformationMessage(t('pushedRepo', { repo: repo.displayName || repo.name, branch: repo.state.branch }));
  });
  reg('ideaGit.forcePush', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    if (getConfig('confirmForcePush', true)) {
      const ok = await vscode.window.showWarningMessage(t('forcePushBranchConfirm', { branch: repo.state.branch }), { modal: true }, 'Force Push');
      if (ok !== 'Force Push') return;
    }
    await actions.pushRepo(repo, { forceWithLease: true });
    vscode.window.showInformationMessage(t('forcePushDone', { branch: repo.state.branch }));
  });
  reg('ideaGit.pushTags', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    await actions.pushRepo(repo, { pushTags: 'all' });
    vscode.window.showInformationMessage(t('pushedTags'));
  });
  reg('ideaGit.fetch', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    await actions.fetchRepo(repo);
    vscode.window.showInformationMessage(t('fetchDone', { repo: repo.displayName || repo.name }));
  });
  reg('ideaGit.fetchAllRepos', async () => {
    await Promise.all(ctx.repos.map((r) => actions.fetchRepo(r)));
    vscode.window.showInformationMessage(t('fetchAllDone', { n: ctx.repos.length }));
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
        { placeHolder: t('updateMethodPlaceholder') }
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
    vscode.window.showInformationMessage(t('updateProjectDone', { method }));
  });

  /* ──────────────────────── Branches, Remotes & Worktrees ──────────────────────── */

  reg('ideaGit.branchCheckout', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    let b = arg?.branch;
    if (!b) {
      const all = [...repo.state.refs.local, ...repo.state.refs.remote];
      const pick = await vscode.window.showQuickPick(all.map((x) => ({ label: x.name, description: x.kind, branch: x })), { placeHolder: t('pickBranchCheckout') });
      if (!pick) return;
      b = pick.branch;
    }
    await doSmartCheckout(repo, b.name, b.kind === 'remote');
  });
  reg('ideaGit.branchCheckoutAndRebase', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo || !arg?.branch) return;
    await actions.checkoutAndRebaseOntoCurrent(repo, arg.branch.name, arg.branch.kind === 'remote');
    vscode.window.showInformationMessage(t('checkoutRebaseDone'));
  });
  reg('ideaGit.branchCreate', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const startPoint = arg?.branch?.name || arg?.sha || undefined;
    const name = await vscode.window.showInputBox({
      prompt: startPoint ? t('newBranchPromptFrom', { from: startPoint }) : t('newBranchPrompt'),
    });
    if (!name || !name.trim()) return;
    await actions.createBranch(repo, name.trim(), startPoint, true);
    vscode.window.showInformationMessage(t('branchCreated', { branch: name.trim() }));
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
    const bName = arg?.branch?.name || (await vscode.window.showQuickPick(repo.state.refs.local.filter((b) => !b.isCurrent).map((b) => b.name), { placeHolder: t('pickLocalBranchDelete') }));
    if (!bName) return;
    try {
      await actions.deleteBranch(repo, bName, false);
    } catch (err) {
      const force = await vscode.window.showWarningMessage(t('branchUnmergedConfirm', { branch: bName, error: err.message }), { modal: true }, 'Force Delete');
      if (force === 'Force Delete') await actions.deleteBranch(repo, bName, true);
    }
  });
  reg('ideaGit.branchRename', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const oldName = arg?.branch?.name || repo.state.branch;
    const newName = await vscode.window.showInputBox({ prompt: t('renameBranchPrompt', { branch: oldName }), value: oldName });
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
    vscode.window.showInformationMessage(t('branchMerged', { branch: branch.name, into: repo.state.branch }));
  });
  reg('ideaGit.branchRebase', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const branch = arg?.branch || await pickBranch(repo, `Rebase ${repo.state.branch} onto`);
    if (!branch) return;
    await actions.rebaseBranch(repo, branch.name, { autostash: true });
    vscode.window.showInformationMessage(t('branchRebased', { branch: repo.state.branch, onto: branch.name }));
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
      vscode.window.showInformationMessage(t('workingTreeSameAs', { ref: arg.branch.name }));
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
      vscode.window.showInformationMessage(t('fileGotFrom', { file: pick.file.path, ref: arg.branch.name }));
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
      const pick = await vscode.window.showQuickPick(files.map((f) => f.path), { placeHolder: t('pickFileFromRef', { ref }) });
      if (!pick) return;
      relPath = pick;
    }
    await actions.getFileFromBranch(repo, ref, relPath);
    vscode.window.showInformationMessage(t('fileGotFrom', { file: relPath, ref }));
  });
  reg('ideaGit.branchUpdate', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const name = arg?.branch?.name || repo.state.branch;
    await actions.updateBranchFastForward(repo, name);
    vscode.window.showInformationMessage(t('branchFastForwarded', { branch: name }));
  });
  reg('ideaGit.branchSetUpstream', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const name = arg?.branch?.name || repo.state.branch;
    const pick = await vscode.window.showQuickPick(repo.state.refs.remote.map((r) => r.name), { placeHolder: t('pickUpstreamBranch', { branch: name }) });
    if (pick) await actions.setUpstream(repo, name, pick);
  });
  reg('ideaGit.branchToggleFavorite', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo || !arg?.branch) return;
    const fav = ctx.toggleFavoriteBranch(repo.root, arg.branch.name);
    branchesProvider.refresh();
    vscode.window.showInformationMessage(t(fav ? 'favoriteAdded' : 'favoriteRemoved', { branch: arg.branch.name }));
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
      const name = await vscode.window.showInputBox({ prompt: t('remoteNamePrompt') });
      if (!name) return;
      const url = await vscode.window.showInputBox({ prompt: 'Remote URL' });
      if (url) await actions.addRemote(repo, name.trim(), url.trim());
    } else if (pick.remote) {
      const sub = await vscode.window.showQuickPick(['Edit URL…', 'Remove Remote'], { placeHolder: pick.remote.name });
      if (sub === 'Edit URL…') {
        const url = await vscode.window.showInputBox({ prompt: t('remoteUrlNewPrompt'), value: pick.remote.fetchUrl });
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
      const br = await vscode.window.showInputBox({ prompt: t('worktreeBranchPrompt') });
      if (!br) return;
      const dir = await vscode.window.showInputBox({
        prompt: t('worktreeDirPrompt'),
        value: path.join(path.dirname(repo.root), `${repo.name}-${br.replace(/[^\w.-]/g, '-')}`),
      });
      if (!dir) return;
      const exists = repo.state.refs.local.some((b) => b.name === br.trim());
      await actions.addWorktree(repo, dir.trim(), br.trim(), !exists);
      vscode.window.showInformationMessage(t('worktreeCreated', { dir: dir.trim() }));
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
    vscode.window.showInformationMessage(t('cherryPickDone', { n: shas.length }));
  });
  reg('ideaGit.commitCherryPickNoCommit', async (arg) => {
    const repo = await pickRepo(arg);
    const shas = arg?.shas?.length ? arg.shas : arg?.sha ? [arg.sha] : [];
    if (!repo || !shas.length) return;
    await actions.cherryPick(repo, shas, { noCommit: true });
    vscode.window.showInformationMessage(t('cherryPickNoCommitDone'));
  });
  reg('ideaGit.commitCherryPickFiles', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo || !arg?.sha || !arg?.paths?.length) return;
    await actions.cherryPickFiles(repo, arg.sha, arg.paths);
    vscode.window.showInformationMessage(t('cherryPickFilesDone', { n: arg.paths.length }));
  });
  reg('ideaGit.commitRevert', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo || !arg?.sha) return;
    await actions.revertCommit(repo, arg.sha);
    vscode.window.showInformationMessage(t('revertedCommit', { sha: shortSha(arg.sha) }));
  });
  reg('ideaGit.commitUndo', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const ok = await vscode.window.showWarningMessage(t('undoCommitConfirm'), { modal: true }, 'Undo Commit');
    if (ok !== 'Undo Commit') return;
    const oldMsg = await actions.undoLastCommit(repo, arg?.sha || 'HEAD');
    commitPanel.focusCommitBox(oldMsg);
    vscode.window.showInformationMessage(t('undoCommitDone'));
  });
  reg('ideaGit.commitReword', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo || !arg?.sha) return;
    const current = await repo.getCommitBody(arg.sha);
    const next = await vscode.window.showInputBox({ prompt: t('rewordPrompt', { sha: shortSha(arg.sha) }), value: current });
    if (next && next.trim()) {
      await actions.rewordCommit(repo, arg.sha, next.trim());
      vscode.window.showInformationMessage(t('rewordDone'));
    }
  });
  reg('ideaGit.commitDrop', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo || !arg?.sha) return;
    const ok = await vscode.window.showWarningMessage(t('dropCommitConfirm', { sha: shortSha(arg.sha) }), { modal: true }, 'Drop Commit');
    if (ok !== 'Drop Commit') return;
    await actions.dropCommit(repo, arg.sha);
    vscode.window.showInformationMessage(t('dropCommitDone', { sha: shortSha(arg.sha) }));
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
    const msg = await vscode.window.showInputBox({ prompt: t('squashPrompt', { n: shas.length }), value: defaultMsg });
    if (!msg || !msg.trim()) return;
    await actions.squashCommits(repo, ordered, msg.trim());
    vscode.window.showInformationMessage(t('squashDone', { n: shas.length }));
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
      prompt: t('resetHardTypePrompt', { branch: repo.state.branch }),
    });
    if (typed === repo.state.branch) {
      await actions.resetBranch(repo, arg.sha, 'hard');
      vscode.window.showInformationMessage(t('resetHardDone', { sha: shortSha(arg.sha) }));
    }
  });

  /* ──────────────────────── Tags, Shelf, Patches ──────────────────────── */

  reg('ideaGit.tagCreate', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const name = await vscode.window.showInputBox({ prompt: t('newTagPrompt') });
    if (!name || !name.trim()) return;
    const msg = (await vscode.window.showInputBox({ prompt: t('newTagMessagePrompt') })) || '';
    await actions.createTag(repo, name.trim(), arg?.sha || undefined, msg.trim());
  });
  reg('ideaGit.tagDelete', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const name = arg?.branch?.name || (await vscode.window.showQuickPick(repo.state.refs.tags
          .slice()
          .sort((a, b) => tagVersionCompare(a.name, b.name))
          .map((tag) => tag.name), { placeHolder: t('pickTagDelete') }));
    if (name) await actions.deleteTag(repo, name);
  });
  reg('ideaGit.tagCheckout', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const name = arg?.branch?.name || (await vscode.window.showQuickPick(repo.state.refs.tags
          .slice()
          .sort((a, b) => tagVersionCompare(a.name, b.name))
          .map((tag) => tag.name), { placeHolder: t('pickTagCheckout') }));
    if (name) await doSmartCheckout(repo, name, false);
  });

  reg('ideaGit.stashPush', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    // Only an explicit file target (right-click / tree view) limits the stash;
    // the command palette always stashes the whole working tree.
    const isUri = Boolean(vscode.Uri) && arg instanceof vscode.Uri;
    const f = (arg && (isUri || (arg.repoRoot && arg.relPath))) ? await resolveActiveFile(arg) : null;
    const msg = await vscode.window.showInputBox({ prompt: t('stashMessagePrompt') });
    if (msg === undefined) return;
    await actions.stashPush(repo, msg, f ? [f.relPath] : []);
  });
  reg('ideaGit.stashFromBranch', async (arg) => {
    const repo = await pickRepo(arg?.branch?.repoRoot ? { repoRoot: arg.branch.repoRoot } : arg);
    if (!repo) return;
    const msg = await vscode.window.showInputBox({ prompt: t('stashMessagePrompt') });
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
    const ok = await vscode.window.showWarningMessage(t('dropStashConfirm', { ref: arg.stash.ref }), { modal: true }, 'Delete');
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
      ? [separator(t('shelfShelfSection')), ...shelfItems]
      : [];
    if (stashItems.length) items.push(separator(t('shelfStashSection')), ...stashItems);
    if (!items.length) {
      vscode.window.showInformationMessage(t('shelfEmpty'));
      return;
    }
    const pick = await vscode.window.showQuickPick(items, { placeHolder: t('unshelvePlaceholder') });
    if (!pick) return;
    const isSeparator = vscode.QuickPickItemKind ? pick.kind === vscode.QuickPickItemKind.Separator : false;
    if (pick.isSeparator || isSeparator) return;
    const removeOption = t('unshelveRemoveOption');
    const mode = await vscode.window.showQuickPick([t('unshelveKeepOption'), removeOption], { placeHolder: pick.label });
    if (!mode) return;
    const remove = mode === removeOption;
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
    const ok = await vscode.window.showWarningMessage(t('dropShelfEntryConfirm', { name: arg.entry.name }), { modal: true }, 'Delete');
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
    vscode.window.showInformationMessage(t('patchExported', { path: uri.fsPath }));
  });
  reg('ideaGit.patchApply', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const uris = await vscode.window.showOpenDialog({ canSelectMany: false, filters: { Patch: ['patch', 'diff'] } });
    if (!uris || !uris.length) return;
    await actions.applyPatch(repo, uris[0].fsPath);
    vscode.window.showInformationMessage(t('patchApplied'));
  });
  reg('ideaGit.patchImportToShelf', async (arg) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const uris = await vscode.window.showOpenDialog({ canSelectMany: false, filters: { Patch: ['patch', 'diff'] } });
    if (!uris || !uris.length) return;
    await actions.importPatchToShelf(repo, uris[0].fsPath);
    vscode.window.showInformationMessage(t('patchImported'));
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
      vscode.window.showInformationMessage(t('noOperationInProgress'));
      return;
    }
    const pick = await vscode.window.showQuickPick(['Continue', 'Skip', 'Abort', 'Resolve Conflicts…'], { placeHolder: t('operationPlaceholder', { op }) });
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
