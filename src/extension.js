'use strict';

const vscode = require('vscode');
const path = require('path');
const { GitContext } = require('./context');
const { setOutputChannel } = require('./git/cli');
const { BlobDocumentProvider, SCHEME } = require('./ui/blobProvider');
const { IdeaFileDecorationProvider } = require('./ui/decorations');
const { IdeaStatusBar } = require('./ui/statusBar');
const { IdeaBlameController } = require('./ui/blame');
const { LogPanelManager } = require('./ui/logPanel');
const { openPushDialog } = require('./ui/pushDialog');
const { CommitPanelProvider } = require('./views/commitPanel');
const { BranchesTreeProvider } = require('./views/branches');
const { ShelfTreeProvider } = require('./views/shelf');
const { SidebarLogViewProvider } = require('./views/logView');
const { registerAllCommands } = require('./commands');
const { debounce, getConfig } = require('./util');

const POLL_INTERVAL_MS = 50000;
const UI_FRAME_DEBOUNCE_MS = 180;
const MAX_INLINE_BLAME_LINES = 5000;

/** Inline blame on very large files is too expensive to run per caret. */
function isFileTooLargeForInlineBlame(repo, fsPath) {
  if (!repo || typeof repo.getFileLineCount !== 'function') return false;
  const relative = path.relative(repo.root, fsPath);
  if (relative.startsWith('..')) return false;
  return repo.getFileLineCount(relative) > MAX_INLINE_BLAME_LINES;
}

async function activate(extCtx) {
  const output = vscode.window.createOutputChannel('Git (IDEA)');
  setOutputChannel(output);
  extCtx.subscriptions.push(output);

  const ctx = new GitContext(extCtx);
  const blobProvider = new BlobDocumentProvider(ctx);
  const decorations = new IdeaFileDecorationProvider(ctx);
  const statusBar = new IdeaStatusBar(ctx);
  const blame = new IdeaBlameController(ctx);
  const logManager = new LogPanelManager(ctx);
  const branchesProvider = new BranchesTreeProvider(ctx);
  const shelfProvider = new ShelfTreeProvider(ctx);
  const sidebarLog = new SidebarLogViewProvider(ctx);
  const panelLog = new SidebarLogViewProvider(ctx, true);
  const commitPanel = new CommitPanelProvider(ctx, () => openPushDialog(ctx));

  extCtx.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(SCHEME, blobProvider),
    vscode.window.registerFileDecorationProvider(decorations),
    vscode.window.registerWebviewViewProvider('ideaGit.commit', commitPanel, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewViewProvider('ideaGit.log', sidebarLog, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewViewProvider('ideaGit.panelLog', panelLog, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerTreeDataProvider('ideaGit.branches', branchesProvider),
    vscode.window.registerTreeDataProvider('ideaGit.shelf', shelfProvider),
    blobProvider,
    decorations,
    statusBar,
    blame,
    logManager,
    ctx
  );

  const updateContextKeys = () => {
    const hasRepo = ctx.repos.length > 0;
    const active = ctx.activeRepo || ctx.repos[0];
    vscode.commands.executeCommand('setContext', 'ideaGit.repository', hasRepo);
    vscode.commands.executeCommand('setContext', 'ideaGit.operation', active ? active.state.operation : 'none');
    vscode.commands.executeCommand('setContext', 'ideaGit.conflicting', Boolean(active && active.state.conflictedCount > 0));
  };

  ctx.on('repoChange', (ev) => {
    updateContextKeys();
    scheduleUiRefresh(Boolean(ev && ev.headChanged));
  });

  ctx.on('activeRepoChanged', () => {
    updateContextKeys();
    statusBar.update();
    sidebarLog.refresh();
    panelLog.refresh();
  });

  ctx.on('reposChanged', () => {
    updateContextKeys();
    scheduleUiRefresh(true);
  });

  let pendingHeadChanged = false;
  let uiRefreshTimer = null;
  const flushUiRefresh = () => {
    uiRefreshTimer = null;
    decorations.rebuild();
    statusBar.update();
    commitPanel.refresh();
    branchesProvider.refresh();
    shelfProvider.refresh();
    if (pendingHeadChanged) { sidebarLog.refresh(); panelLog.refresh(); }
    pendingHeadChanged = false;
  };
  /** Coalesce the bursts of repository changes into a single UI update. */
  function scheduleUiRefresh(headChanged = false) {
    pendingHeadChanged = pendingHeadChanged || headChanged;
    if (uiRefreshTimer) clearTimeout(uiRefreshTimer);
    uiRefreshTimer = setTimeout(flushUiRefresh, UI_FRAME_DEBOUNCE_MS);
  }

  registerAllCommands(extCtx, {
    ctx,
    commitPanel,
    branchesProvider,
    shelfProvider,
    sidebarLog,
    panelLog,
    logManager,
    blame,
    output,
  });

  // Discover repos in workspace
  await ctx.discoverRepos(vscode.workspace.workspaceFolders || []);
  updateContextKeys();
  await ctx.refreshAll();

  /** Refresh only the repository owning a file, without refs and stashes. */
  const refreshRepoOfFile = async (fsPath) => {
    const repo = await ctx.repoForFile(fsPath);
    if (!repo) return null;
    await repo.refresh({ skipRefs: true, skipStashes: true });
    return repo;
  };

  // Reference fingerprints used to skip the expensive ref/stash reads.
  const refStamps = new Map();
  const refsChanged = (repo) => {
    const stamp = repo.refsStamp();
    const previous = refStamps.get(repo.root);
    refStamps.set(repo.root, stamp);
    return previous !== stamp;
  };

  const pollRepositories = async () => {
    if (!getConfig('autoRefresh', true)) return;
    const changed = [];
    for (const repo of ctx.repos) {
      const refsMoved = refsChanged(repo);
      await repo.refresh(refsMoved ? {} : { skipRefs: true, skipStashes: true });
      if (refsMoved) changed.push(repo);
    }
    if (changed.length) {
      branchesProvider.refresh();
      shelfProvider.refresh();
    }
  };

  extCtx.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(async () => {
      await ctx.discoverRepos(vscode.workspace.workspaceFolders || []);
      updateContextKeys();
      await ctx.refreshAll();
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      blame.invalidateFile(doc.uri.fsPath);
      if (!getConfig('autoRefresh', true)) return;
      refreshRepoOfFile(doc.uri.fsPath).then(() => {
        commitPanel.refresh();
      });
    }),
    vscode.window.onDidChangeActiveTextEditor(async (ed) => {
      if (ed && ed.document.uri.scheme === 'file') {
        const repo = await ctx.ensureRepoForFile(ed.document.uri.fsPath);
        if (repo) ctx.setActiveRepo(repo);
        if (!isFileTooLargeForInlineBlame(repo, ed.document.uri.fsPath)) blame.updateCaretBlame(ed);
      }
    }),
    vscode.window.onDidChangeTextEditorSelection(
      debounce((ev) => {
        const editor = ev.textEditor;
        if (!editor) return;
        const repo = ctx.activeRepo;
        if (isFileTooLargeForInlineBlame(repo, editor.document.uri.fsPath)) return;
        blame.updateCaretBlame(editor);
      }, 180)
    ),
    vscode.window.onDidChangeWindowState((st) => {
      if (!st.focused || !getConfig('autoRefresh', true)) return;
      ctx.refreshAll({ skipRefs: true, skipStashes: true }).then(() => {
        branchesProvider.refresh();
        shelfProvider.refresh();
      });
    })
  );

  // Foreground-only poll; refs and stashes are only re-read when they moved.
  const timer = setInterval(() => {
    if (vscode.window.state?.focused && getConfig('autoRefresh', true)) {
      pollRepositories();
    }
  }, POLL_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
  extCtx.subscriptions.push({ dispose: () => clearInterval(timer) });

  return { ctx, commitPanel, branchesProvider, shelfProvider, sidebarLog, logManager, blame };
}

function deactivate() {}

module.exports = {
  activate,
  deactivate,
};
