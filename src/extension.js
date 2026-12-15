'use strict';

const vscode = require('vscode');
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
    decorations.rebuild();
    statusBar.update();
    commitPanel.refresh();
    branchesProvider.refresh();
    shelfProvider.refresh();
    if (ev.headChanged) { sidebarLog.refresh(); panelLog.refresh(); }
  });

  ctx.on('activeRepoChanged', () => {
    updateContextKeys();
    statusBar.update();
    sidebarLog.refresh();
    panelLog.refresh();
  });

  ctx.on('reposChanged', () => {
    updateContextKeys();
    decorations.rebuild();
    statusBar.update();
    commitPanel.refresh();
    branchesProvider.refresh();
    shelfProvider.refresh();
    sidebarLog.refresh();
    panelLog.refresh();
  });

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

  const triggerRefresh = debounce(() => {
    if (getConfig('autoRefresh', true)) {
      ctx.refreshAll().then(() => {
        branchesProvider.refresh();
        shelfProvider.refresh();
      });
    }
  }, 400);

  extCtx.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(async () => {
      await ctx.discoverRepos(vscode.workspace.workspaceFolders || []);
      updateContextKeys();
      await ctx.refreshAll();
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      blame.invalidateFile(doc.uri.fsPath);
      triggerRefresh();
    }),
    vscode.window.onDidChangeActiveTextEditor(async (ed) => {
      if (ed && ed.document.uri.scheme === 'file') {
        const repo = await ctx.ensureRepoForFile(ed.document.uri.fsPath);
        if (repo) ctx.setActiveRepo(repo);
        blame.updateCaretBlame(ed);
      }
    }),
    vscode.window.onDidChangeTextEditorSelection(
      debounce((ev) => blame.updateCaretBlame(ev.textEditor), 180)
    ),
    vscode.window.onDidChangeWindowState((st) => {
      if (st.focused) triggerRefresh();
    })
  );

  // Foreground-only 20s poll
  const timer = setInterval(() => {
    if (vscode.window.state?.focused && getConfig('autoRefresh', true)) {
      ctx.refreshAll().then(() => {
        branchesProvider.refresh();
        shelfProvider.refresh();
      });
    }
  }, 20000);
  if (typeof timer.unref === 'function') timer.unref();
  extCtx.subscriptions.push({ dispose: () => clearInterval(timer) });

  return { ctx, commitPanel, branchesProvider, shelfProvider, sidebarLog, logManager, blame };
}

function deactivate() {}

module.exports = {
  activate,
  deactivate,
};
