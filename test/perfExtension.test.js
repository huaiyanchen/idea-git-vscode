'use strict';
const test = require('node:test');
const assert = require('node:assert');

const Module = require('module');
const originalLoad = Module._load;

function buildVscodeMock(handlers = {}) {
  return {
    env: { language: 'en' },
    workspace: {
      getConfiguration: () => ({ get: (_key, fallback) => fallback }),
      workspaceFolders: [],
      registerTextDocumentContentProvider: () => ({ dispose() {} }),
      onDidChangeWorkspaceFolders: handlers.onDidChangeWorkspaceFolders || (() => ({ dispose() {} })),
      onDidSaveTextDocument: handlers.onDidSaveTextDocument || (() => ({ dispose() {} })),
    },
    window: {
      createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
      registerFileDecorationProvider: () => ({ dispose() {} }),
      registerWebviewViewProvider: () => ({ dispose() {} }),
      registerTreeDataProvider: () => ({ dispose() {} }),
      createTextEditorDecorationType: () => ({ dispose() {} }),
      createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
      showErrorMessage: () => undefined,
      showInformationMessage: () => undefined,
      showWarningMessage: () => undefined,
      onDidChangeActiveTextEditor: handlers.onDidChangeActiveTextEditor || (() => ({ dispose() {} })),
      onDidChangeTextEditorSelection: () => ({ dispose() {} }),
      onDidChangeWindowState: handlers.onDidChangeWindowState || (() => ({ dispose() {} })),
      state: { focused: true },
    },
    commands: { executeCommand: async () => undefined },
    StatusBarAlignment: { Left: 1 },
    ThemeColor: class {},
    MarkdownString: class {},
    EventEmitter: class { constructor() { this.event = () => {}; } fire() {} },
    Uri: { file: (fsPath) => ({ fsPath, scheme: 'file', path: fsPath }) },
  };
}

const CACHE_KEYS = ['contextPath', 'commandsPath', 'viewPath', 'extensionPath'];

function restoreCache(originals) {
  for (const key of CACHE_KEYS) {
    const original = originals[key.replace('Path', '')];
    if (original) require.cache[key] = original;
    else delete require.cache[key];
  }
}

class FakeContext {
  constructor(repos) {
    this.repos = repos || [];
    this.activeRepo = this.repos[0] || null;
    this.listeners = new Map();
  }
  on(event, handler) { this.listeners.set(event, handler); }
  emit(event, payload) { this.listeners.get(event)?.(payload); }
  async discoverRepos() { return this.repos; }
  async refreshAll(opts) {
    this.refreshAllCalls = (this.refreshAllCalls || 0) + 1;
    this.lastRefreshAllOpts = opts;
  }
  async repoForFile(fsPath) { return this.repoResolver ? this.repoResolver(fsPath) : null; }
  async ensureRepoForFile(fsPath) { return this.repoResolver ? this.repoResolver(fsPath) : null; }
  setActiveRepo(repo) { this.activeRepo = repo; }
  getChangelists() { return { activeId: 'default', lists: [], assignments: {} }; }
  get _loadState() { return (_key, fallback) => fallback; }
}

/** Load src/extension.js with a fake GitContext so the wiring can be observed. */
async function activateExtension(vscodeMock, { repos = [], repoForFile, decorate } = {}) {
  const contextPath = require.resolve('../src/context');
  const commandsPath = require.resolve('../src/commands');
  const viewPath = require.resolve('../src/views/logView');
  const extensionPath = require.resolve('../src/extension');
  const originals = {
    context: require.cache[contextPath],
    commands: require.cache[commandsPath],
    view: require.cache[viewPath],
    extension: require.cache[extensionPath],
  };
  const decorationPath = require.resolve('../src/ui/decorations');
  const statusPath = require.resolve('../src/ui/statusBar');
  const originalsDecorations = require.cache[decorationPath];
  const originalsStatus = require.cache[statusPath];

  class Context extends FakeContext {
    constructor() { super(repos); this.repoResolver = repoForFile; }
  }
  require.cache[contextPath] = {
    id: contextPath, filename: contextPath, loaded: true,
    exports: { ...(originals.context?.exports || {}), GitContext: Context },
  };
  require.cache[commandsPath] = {
    id: commandsPath, filename: commandsPath, loaded: true,
    exports: { registerAllCommands: () => {} },
  };
  require.cache[viewPath] = {
    id: viewPath, filename: viewPath, loaded: true,
    exports: { SidebarLogViewProvider: class { refresh() {} } },
  };
  const decorations = decorate?.decorations || { rebuild() {} };
  const statusBar = decorate?.statusBar || { update() {} };
  require.cache[decorationPath] = {
    id: decorationPath, filename: decorationPath, loaded: true,
    exports: { IdeaFileDecorationProvider: class { constructor() { return decorations; } } },
  };
  require.cache[statusPath] = {
    id: statusPath, filename: statusPath, loaded: true,
    exports: { IdeaStatusBar: class { constructor() { return statusBar; } } },
  };
  delete require.cache[extensionPath];

  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') return vscodeMock;
    return originalLoad.call(this, request, parent, isMain);
  };
  let activate;
  try {
    ({ activate } = require('../src/extension'));
  } finally {
    Module._load = originalLoad;
  }
  const result = await activate({ subscriptions: [] });
  return {
    result,
    ctx: result.ctx,
    restore: () => {
      restoreCache(originals);
      if (originalsDecorations) require.cache[decorationPath] = originalsDecorations;
      else delete require.cache[decorationPath];
      if (originalsStatus) require.cache[statusPath] = originalsStatus;
      else delete require.cache[statusPath];
    },
  };
}

test('saving a file refreshes only the owning repository', async () => {
  let saveHandler = null;
  const vscodeMock = buildVscodeMock({
    onDidSaveTextDocument: (handler) => { saveHandler = handler; return { dispose() {} }; },
  });
  const refreshed = [];
  const state = { operation: 'none', conflictedCount: 0, branch: 'main' };
  const repoA = { root: '/repo-a', state, refresh: async (opts) => { refreshed.push(['a', opts]); } };
  const repoB = { root: '/repo-b', state, refresh: async (opts) => { refreshed.push(['b', opts]); } };
  const { restore } = await activateExtension(vscodeMock, {
    repos: [repoA, repoB],
    repoForFile: (fsPath) => (fsPath.startsWith('/repo-a') ? repoA : repoB),
  });
  try {
    saveHandler({ uri: { fsPath: '/repo-a/file.txt', scheme: 'file' } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(refreshed.length, 1, 'only one repository is refreshed');
    assert.equal(refreshed[0][0], 'a');
    assert.equal(refreshed[0][1].skipRefs, true, 'the save refresh skips the refs');
    assert.equal(refreshed[0][1].skipStashes, true, 'the save refresh skips the stashes');
  } finally {
    restore();
  }
});

test('the background poll uses a long interval', async () => {
  const intervals = [];
  const originalSetInterval = global.setInterval;
  global.setInterval = (fn, ms) => { intervals.push(ms); return { unref() {} }; };
  const vscodeMock = buildVscodeMock();
  const { restore } = await activateExtension(vscodeMock, { repos: [] });
  try {
    assert.equal(intervals.length, 1);
    assert.ok(intervals[0] >= 45000 && intervals[0] <= 60000, `the poll interval is 45-60s, got ${intervals[0]}`);
  } finally {
    global.setInterval = originalSetInterval;
    restore();
  }
});

test('the window focus refresh skips refs and stashes', async () => {
  let focusHandler = null;
  const vscodeMock = buildVscodeMock({
    onDidChangeWindowState: (handler) => { focusHandler = handler; return { dispose() {} }; },
  });
  const { restore, ctx } = await activateExtension(vscodeMock, { repos: [] });
  try {
    focusHandler({ focused: true });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(ctx.refreshAllCalls >= 1, 'the window focus refreshes the repositories');
    assert.equal(ctx.lastRefreshAllOpts.skipRefs, true);
    assert.equal(ctx.lastRefreshAllOpts.skipStashes, true);
  } finally {
    restore();
  }
});

test('repository change bursts are coalesced into one UI update', async () => {
  const vscodeMock = buildVscodeMock();
  const decorations = { rebuilds: 0, rebuild() { this.rebuilds += 1; } };
  const statusBar = { updates: 0, update() { this.updates += 1; } };
  const { result, restore } = await activateExtension(vscodeMock, {
    repos: [],
    decorate: { decorations, statusBar },
  });
  try {
    result.ctx.emit('repoChange', { repo: {}, headChanged: false });
    result.ctx.emit('repoChange', { repo: {}, headChanged: false });
    result.ctx.emit('repoChange', { repo: {}, headChanged: false });
    assert.equal(decorations.rebuilds, 0, 'the UI is not updated synchronously');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(decorations.rebuilds, 1, 'the burst results in a single UI update');
    assert.equal(statusBar.updates, 1);
  } finally {
    restore();
  }
});

test('the inline blame is skipped for very large files', async () => {
  let editorHandler = null;
  const vscodeMock = buildVscodeMock({
    onDidChangeActiveTextEditor: (handler) => { editorHandler = handler; return { dispose() {} }; },
  });
  const blameCalls = [];
  const repo = {
    root: '/repo-a',
    state: { operation: 'none', conflictedCount: 0 },
    getFileLineCount: () => 9000,
  };
  const originalBlamePath = require.resolve('../src/ui/blame');
  const originalBlame = require.cache[originalBlamePath];
  require.cache[originalBlamePath] = {
    id: originalBlamePath, filename: originalBlamePath, loaded: true,
    exports: {
      IdeaBlameController: class {
        constructor() {}
        updateCaretBlame() { blameCalls.push('blame'); }
        invalidateFile() {}
      },
    },
  };
  const { restore } = await activateExtension(vscodeMock, {
    repos: [repo],
    repoForFile: () => repo,
  });
  try {
    await editorHandler({ document: { uri: { fsPath: '/repo-a/huge.ts', scheme: 'file' } } });
    assert.equal(blameCalls.length, 0, 'the inline blame is skipped for huge files');
  } finally {
    if (originalBlame) require.cache[originalBlamePath] = originalBlame;
    else delete require.cache[originalBlamePath];
    restore();
  }
});
