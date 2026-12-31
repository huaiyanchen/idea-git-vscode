'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const Module = require('module');
const originalLoad = Module._load;
const executedCommands = [];
const vscodeMock = {
  env: { language: 'en' },
  workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }) },
  window: {
    showErrorMessage: () => undefined,
    showInformationMessage: () => undefined,
    showWarningMessage: () => undefined,
    showInputBox: async () => undefined,
    showQuickPick: async () => undefined,
    createWebviewPanel: () => {
      vscodeMock.window.createdPanels += 1;
      return { webview: { html: '', onDidReceiveMessage: () => ({ dispose() {} }) }, dispose() {} };
    },
    createdPanels: 0,
    createTextEditorDecorationType: () => ({ dispose() {} }),
  },
  commands: {
    registered: new Map(),
    registerCommand: (id, fn) => {
      vscodeMock.commands.registered.set(id, fn);
      return { dispose: () => vscodeMock.commands.registered.delete(id) };
    },
    executeCommand: async (...args) => {
      executedCommands.push(args);
      return undefined;
    },
  },
  Uri: class Uri {
    constructor(fsPath) { this.fsPath = fsPath; this.scheme = 'file'; this.path = fsPath; }
    static file(fsPath) { return new Uri(fsPath); }
    static parse(value) { return { toString: () => value, with: () => ({}), path: new URL(value).pathname, query: new URL(value).search }; };
  },
  ThemeColor: class { constructor(id) { this.id = id; } },
  Range: class { constructor(a, b, c, d) { this.start = a; this.end = b; } },
  Position: class { constructor(line, character) { this.line = line; this.character = character; } },
  MarkdownString: class { appendMarkdown() {} },
};
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return vscodeMock;
  return originalLoad.call(this, request, parent, isMain);
};
const pkg = require('../package.json');
const en = require('../package.nls.json');
const zh = require('../package.nls.zh-cn.json');
const { parseSelectionHistory } = require('../src/ui/selectionHistory');
const { buildCompareModel } = require('../src/ui/compareView');
const shelfStore = require('../src/git/shelf');
delete require.cache[require.resolve('../src/git/repo')];
const { Repo } = require('../src/git/repo');
const actions = require('../src/git/actions');
const { LogSession, renderLogHtml, LOG_CLIENT_JS } = require('../src/ui/logPanel');
const { GitContext } = require('../src/context');
const { isSameOrChildPath, normalizePathForComparison, repoRelativePath } = require('../src/util');
Module._load = originalLoad;

function git(root, ...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

// Creating a symbolic link needs developer mode on Windows. The tests that
// rely on one are skipped there instead of failing on the host.
function makeSymlink(target, link, t) {
  try {
    fs.symlinkSync(target, link, 'dir');
    return true;
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) {
      t.skip(`symbolic links are not available on this host (${error.code})`);
      return false;
    }
    throw error;
  }
}

// Returns the body of the focusFiles handler of the webview client. The
// handler is taken by its braces so that the check keeps working when the
// handler grows.
function focusFilesHandler(client) {
  const start = client.indexOf("msg.type === 'focusFiles'");
  assert.ok(start >= 0, 'the focusFiles handler exists');
  const open = client.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < client.length; index += 1) {
    if (client[index] === '{') depth += 1;
    else if (client[index] === '}') {
      depth -= 1;
      if (depth === 0) return client.slice(start, index + 1);
    }
  }
  return client.slice(start);
}

let BASE_BRANCH = '';

function setupRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-review-'));
  git(root, 'init');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(root, 'a.txt'), 'one\n');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'base');
  BASE_BRANCH = git(root, 'symbolic-ref', '--short', 'HEAD');
  return root;
}

function loadCommands(actionOverrides = {}) {
  const commandsPath = require.resolve('../src/commands');
  const actionsPath = require.resolve('../src/git/actions');
  const originalActions = require.cache[actionsPath]?.exports;
  delete require.cache[commandsPath];
  require.cache[actionsPath].exports = { ...actions, ...actionOverrides };
  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') return vscodeMock;
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require('../src/commands').registerAllCommands;
  } finally {
    Module._load = originalLoad;
    if (originalActions) require.cache[actionsPath].exports = originalActions;
  }
}

function loadExtension() {
  const viewPath = require.resolve('../src/views/logView');
  require.cache[viewPath] = {
    id: viewPath, filename: viewPath, loaded: true,
    exports: { SidebarLogViewProvider: class { refresh() {} } },
  };
  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') return vscodeMock;
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require('../src/extension').activate;
  } finally {
    Module._load = originalLoad;
    delete require.cache[viewPath];
  }
}

test('nls key sets are identical in both locales', () => {
  const enKeys = Object.keys(en).sort();
  const zhKeys = Object.keys(zh).sort();
  assert.deepEqual(enKeys, zhKeys);
});

test('every Git submenu command is declared in contributes.commands', () => {
  const declared = new Set(pkg.contributes.commands.map((c) => c.command));
  for (const item of pkg.contributes.menus['ideaGit.fileMenu']) {
    assert.ok(declared.has(item.command), `submenu command not declared: ${item.command}`);
  }
  for (const item of pkg.contributes.menus['ideaGit.fileMenu']) {
    assert.ok(item.when, `submenu entry without when clause: ${item.command}`);
    assert.notEqual(item.when, 'false', `submenu command hidden: ${item.command}`);
  }
});

test('manifest command titles use a shared category and clean bilingual short names', () => {
  for (const cmd of pkg.contributes.commands) {
    assert.equal(cmd.category, '%cmd.category%', `${cmd.command} missing shared category`);
    const key = cmd.title.slice(1, -1);
    assert.ok(en[key] && zh[key], `${cmd.command} title missing in locales`);
    assert.equal(en[key].includes('Git (IDEA):'), false, `${cmd.command} en title keeps prefix`);
    assert.equal(zh[key].includes('Git (IDEA):'), false, `${cmd.command} zh title keeps prefix`);
    assert.equal(/\((?!Alt|Ctrl|Shift|HEAD)[A-Za-z][^)]*\)/.test(zh[key]), false, `${cmd.command} zh title mixes English`);
  }
  assert.equal(en['cmd.category'], 'Git (IDEA)');
  assert.equal(zh['cmd.category'], 'Git (IDEA)');
});

test('packaged extension manifest and locale files remain aligned', () => {
  const ignore = fs.readFileSync(path.join(__dirname, '..', '.vscodeignore'), 'utf8');
  assert.equal(/^package\.nls(\.|$)/m.test(ignore), false, '.vscodeignore must not exclude package.nls files');
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  const used = new Set();
  JSON.stringify(pkg, (_key, value) => {
    if (typeof value === 'string' && value.startsWith('%') && value.endsWith('%')) used.add(value.slice(1, -1));
    return value;
  });
  for (const key of used) {
    assert.ok(Object.hasOwn(en, key), `en nls missing ${key}`);
    assert.ok(Object.hasOwn(zh, key), `zh nls missing ${key}`);
  }
});

test('log commands update both sidebar and bottom panel providers regardless of visibility', async () => {
  const inputValues = [];
  vscodeMock.window.showInputBox = async (options) => { inputValues.push(options.value); return options.value; };
  const extCtx = { subscriptions: [] };
  const repo = { root: '/repo', state: { branch: 'main', refs: { local: [], remote: [], tags: [] } }, refresh: async () => {} };
  const makeLog = () => ({ view: { visible: true }, filter: {}, refreshed: 0, cleared: 0, setFilter(patch) { Object.assign(this.filter, patch); }, refresh() { this.refreshed += 1; }, clearFilter() { this.cleared += 1; } });
  const sidebarLog = makeLog();
  const panelLog = makeLog();
  const registerAllCommands = loadCommands();
  registerAllCommands(extCtx, {
    ctx: { repos: [repo], activeRepo: repo, refreshAll: async () => {}, setActiveRepo: () => {} },
    commitPanel: { refresh: () => {} },
    branchesProvider: { refresh: () => {} },
    shelfProvider: { refresh: () => {} },
    sidebarLog,
    panelLog,
    logManager: {},
    blame: {},
    output: {},
  });
  await vscodeMock.commands.registered.get('ideaGit.logFilterBranch')({ branch: { name: 'main' }, repo });
  assert.equal(sidebarLog.filter.branch, '/repo::main');
  assert.equal(panelLog.filter.branch, '/repo::main');
  await vscodeMock.commands.registered.get('ideaGit.logClearFilter')();
  assert.equal(sidebarLog.cleared, 1);
  assert.equal(panelLog.cleared, 1);
  await vscodeMock.commands.registered.get('ideaGit.logSearch')();
  assert.equal(inputValues.length, 1);
  assert.equal(sidebarLog.filter.text, '');
  assert.equal(panelLog.filter.text, '');
  sidebarLog.view.visible = false;
  panelLog.view.visible = true;
  panelLog.filter.text = 'panel';
  await vscodeMock.commands.registered.get('ideaGit.logSearch')();
  assert.equal(inputValues[1], 'panel');
  assert.equal(sidebarLog.filter.text, 'panel');
  assert.equal(panelLog.filter.text, 'panel');
  await vscodeMock.commands.registered.get('ideaGit.refresh')();
  assert.equal(sidebarLog.refreshed, 1);
  assert.equal(panelLog.refreshed, 1);
});

test('discoverRepos registers parent repositories and depth-two nested repositories', async () => {
  const parent = setupRepo();
  const workspaceSubdir = path.join(parent, 'nested', 'workspace');
  const childRoot = path.join(workspaceSubdir, 'modules', 'child-repo');
  fs.mkdirSync(childRoot, { recursive: true });
  git(childRoot, 'init');
  git(childRoot, 'config', 'user.email', 'test@example.com');
  git(childRoot, 'config', 'user.name', 'Test');

  const ctx = new GitContext({ workspaceState: { get: (_k, fallback) => fallback } });
  await ctx.discoverRepos([{ uri: { fsPath: workspaceSubdir } }]);
  assert.ok(ctx.repos.some((repo) => isSameOrChildPath(repo.root, parent) && isSameOrChildPath(parent, repo.root)));
  assert.ok(ctx.repos.some((repo) => isSameOrChildPath(repo.root, childRoot) && isSameOrChildPath(childRoot, repo.root)));
  ctx.dispose();
});

test('ensureRepoForFile dynamically registers outside repository files idempotently and retains the repo', async () => {
  const repoRoot = setupRepo();
  const deepFile = path.join(repoRoot, 'deep', 'nested', 'file.txt');
  fs.mkdirSync(path.dirname(deepFile), { recursive: true });
  fs.writeFileSync(deepFile, 'content\n');
  const ctx = new GitContext({ workspaceState: { get: (_k, fallback) => fallback } });
  ctx.repos = [];
  let refreshed = 0;
  ctx.on('reposChanged', () => { refreshed += 1; });
  const repo = await ctx.ensureRepoForFile(deepFile);
  assert.ok(repo, 'repo not registered');
  assert.ok(repo.state.branch, 'dynamic repo is refreshed before it is returned');
  assert.ok(repo.state.refs.local.length > 0, 'dynamic repo refs are ready before repository-level commands continue');
  assert.ok(refreshed > 0, 'dynamic registration refreshes repository UI');
  assert.equal(path.resolve(repo.root), path.resolve(repoRoot));
  assert.equal(await ctx.ensureRepoForFile(deepFile), repo);
  assert.equal(ctx.repos.length, 1);
  let activeEvents = 0;
  ctx.on('activeRepoChanged', () => { activeEvents += 1; });
  assert.equal(await ctx.repoForFile(path.join(path.dirname(repoRoot), 'not-a-repo', 'file.txt')), null);
  assert.equal(activeEvents, 0, 'unknown file never falls back to the active repository');
  await ctx.discoverRepos([]);
  assert.equal(ctx.repos.length, 1);
  assert.equal(ctx.repos[0], repo);
  assert.equal(repo.disposed, false);
  ctx.dispose();
});

test('discoverRepos deduplicates symlinked workspace roots and emits an initial active repository', async (t) => {
  const repoRoot = setupRepo();
  const link = `${repoRoot}-link`;
  if (!makeSymlink(repoRoot, link, t)) return;
  const ctx = new GitContext({ workspaceState: { get: (_k, fallback) => fallback } });
  let activeEvents = 0;
  ctx.on('activeRepoChanged', () => { activeEvents += 1; });
  await ctx.discoverRepos([{ uri: { fsPath: repoRoot } }, { uri: { fsPath: link } }]);
  assert.equal(ctx.repos.length, 1);
  assert.equal(ctx.repos[0].root, repoRoot, 'the repository keeps its lexical workspace path');
  assert.equal(activeEvents, 1);
  ctx.dispose();
});

test('nested repositories keep their lexical roots for stable persistence keys', async (t) => {
  const realWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-nested-'));
  const nested = path.join(realWorkspace, 'modules', 'nested-repo');
  fs.mkdirSync(nested, { recursive: true });
  git(nested, 'init');
  const workspace = `${realWorkspace}-link`;
  if (!makeSymlink(realWorkspace, workspace, t)) return;
  const ctx = new GitContext({ workspaceState: { get: (_k, fallback) => fallback } });
  await ctx.discoverRepos([{ uri: { fsPath: workspace } }]);
  const nestedRepo = ctx.repos.find((repo) => path.basename(repo.root) === 'nested-repo');
  assert.ok(nestedRepo, 'the nested repository is discovered');
  assert.equal(nestedRepo.root, path.join(workspace, 'modules', 'nested-repo'), 'the nested repository keeps the lexical path');
  ctx.dispose();
});

test('changelist and favorite keys migrate from the real path of v1.1.1', async (t) => {
  const realRoot = setupRepo();
  const root = `${realRoot}-link`;
  if (!makeSymlink(realRoot, root, t)) return;
  const ctx = new GitContext({ workspaceState: { get: (_k, fallback) => fallback } });
  const legacyRoot = fs.realpathSync(realRoot);
  assert.notEqual(legacyRoot, root, 'the legacy root differs from the lexical root');
  ctx._changelists.assignments[`${legacyRoot}::a.txt`] = 'cl_legacy';
  ctx._changelists.lists.push({ id: 'cl_legacy', name: 'Legacy', comment: '' });
  ctx._favorites.add(`${legacyRoot}::main`);
  assert.equal(ctx.getChangelistForFile(root, 'a.txt'), 'cl_legacy');
  assert.equal(ctx.isFavoriteBranch(root, 'main'), true);
  ctx.dispose();
});

test('repoRelativePath rejects paths that escape the repository', (t) => {
  const root = setupRepo();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-outside-'));
  const link = path.join(root, 'escape');
  if (!makeSymlink(outside, link, t)) return;
  fs.writeFileSync(path.join(outside, 'f.txt'), 'x\n');
  assert.equal(repoRelativePath(root, path.join(link, 'f.txt')), 'escape/f.txt');
  assert.equal(repoRelativePath(root, path.join(outside, 'f.txt')), null);
});

test('repoRelativePath resolves a missing file through a symlinked workspace', (t) => {
  const root = setupRepo();
  const link = `${root}-link`;
  if (!makeSymlink(root, link, t)) return;
  const missing = path.join(link, 'deep', 'nested', 'newfile.txt');
  const rel = repoRelativePath(root, missing);
  assert.ok(rel, 'the missing file still resolves to a repository path');
  assert.equal(rel.startsWith('..'), false);
  assert.equal(rel, 'deep/nested/newfile.txt');
});

test('the normalized path cache recomputes after the TTL expires', (t) => {
  const util = require('../src/util');
  const root = setupRepo();
  const target = path.join(root, 'target');
  fs.mkdirSync(target);
  const link = path.join(root, 'link');
  if (!makeSymlink(target, link, t)) return;
  let now = Date.now();
  util.setNormalizedPathCacheOptions({ now: () => now, ttlMs: 1000, reset: true });
  try {
    assert.equal(normalizePathForComparison(link), fs.realpathSync(target));
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-ttl-'));
    fs.unlinkSync(link);
    if (!makeSymlink(other, link, t)) return;
    assert.equal(normalizePathForComparison(link), fs.realpathSync(target), 'the cached value survives inside the TTL');
    now += 5000;
    assert.equal(normalizePathForComparison(link), fs.realpathSync(other), 'the value is recomputed after the TTL');
  } finally {
    util.setNormalizedPathCacheOptions({ now: () => Date.now(), ttlMs: 2000, reset: true });
  }
});

test('discoverRepos removes a dynamic repository whose root was deleted', async (t) => {
  const root = setupRepo();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ctx = new GitContext({ workspaceState: { get: (_k, fallback) => fallback } });
  const repo = await ctx.ensureRepoForFile(path.join(root, 'a.txt'));
  assert.equal(repo.disposed, false);
  fs.rmSync(root, { recursive: true, force: true });
  await ctx.discoverRepos([]);
  assert.equal(ctx.repos.length, 0);
  assert.equal(repo.disposed, true);
  ctx.dispose();
});

test('failed repository probes are cached briefly per directory', async () => {
  const ctx = new GitContext({ workspaceState: { get: (_k, fallback) => fallback } });
  let probes = 0;
  ctx.findRepoRoot = async () => { probes += 1; return null; };
  const first = path.join(os.tmpdir(), 'idea-no-repo', 'a.txt');
  const second = path.join(os.tmpdir(), 'idea-no-repo', 'b.txt');
  assert.equal(await ctx.repoForFile(first), null);
  assert.equal(await ctx.repoForFile(second), null);
  assert.equal(probes, 1);
  ctx.dispose();
});

test('ensureRepoForFile reuses the negative probe instead of probing again', async () => {
  const ctx = new GitContext({ workspaceState: { get: (_k, fallback) => fallback } });
  ctx.repos = [];
  let probes = 0;
  ctx.findRepoRoot = async () => { probes += 1; return null; };
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-probe-'));
  const first = path.join(directory, 'a.txt');
  const second = path.join(directory, 'b.txt');
  assert.equal(await ctx.ensureRepoForFile(first), null);
  assert.equal(await ctx.ensureRepoForFile(second), null);
  assert.equal(probes, 1, 'the second lookup reuses the negative probe');
  assert.equal(await ctx.repoForFile(first), null);
  assert.equal(probes, 1, 'repoForFile shares the same negative probe');
  ctx.dispose();
});

test('concurrent file commands do not swallow each other’s message', async () => {
  const warnings = [];
  vscodeMock.window.showWarningMessage = (message) => { warnings.push(message); };
  const deferred = {};
  deferred.promise = new Promise((resolve) => { deferred.resolve = resolve; });
  const registerAllCommands = loadCommands();
  const ctx = {
    repos: [],
    activeRepo: null,
    repoForFile: async () => null,
    ensureRepoForFile: async (fsPath) => {
      if (fsPath.endsWith('outside.txt')) {
        await deferred.promise;
        return null;
      }
      return { root: '/some/repo', state: { branch: 'main', refs: { local: [], remote: [], tags: [] } } };
    },
  };
  registerAllCommands({ subscriptions: [] }, {
    ctx,
    commitPanel: {}, branchesProvider: {}, shelfProvider: {}, sidebarLog: {}, panelLog: {}, logManager: {}, blame: {}, output: {},
  });
  const outside = vscodeMock.commands.registered.get('ideaGit.stage');
  const inside = vscodeMock.commands.registered.get('ideaGit.fileHistory');
  const outsidePromise = outside(vscodeMock.Uri.file('/tmp/outside.txt'));
  const insidePromise = inside(vscodeMock.Uri.file('/tmp/other/file.txt'));
  await insidePromise;
  deferred.resolve();
  await outsidePromise;
  assert.equal(warnings.length, 2, 'both commands report their own problem');
  assert.equal(new Set(warnings).size, 2, 'the two messages differ');
});

test('symlinked workspace file commands keep repository-relative paths', async (t) => {
  const repoRoot = setupRepo();
  const link = `${repoRoot}-link`;
  if (!makeSymlink(repoRoot, link, t)) return;
  const file = path.join(link, 'deep', 'nested', 'file.txt');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'content\n');
  assert.equal(repoRelativePath(repoRoot, file), 'deep/nested/file.txt');
  const ctx = new GitContext({ workspaceState: { get: (_k, fallback) => fallback } });
  const repo = await ctx.ensureRepoForFile(file);
  assert.ok([repoRoot, link].includes(repo.root));
  const pathsByAction = {};
  const recordPaths = (action) => async (_repo, paths) => { pathsByAction[action] = paths; };
  let history;
  let blameArgs;
  repo.getBlame = async (rel) => { blameArgs = rel; return []; };
  const originalWarning = vscodeMock.window.showWarningMessage;
  vscodeMock.window.showWarningMessage = async () => 'Rollback';
  const registerAllCommands = loadCommands({
    stageFiles: recordPaths('stage'),
    unstageFiles: recordPaths('unstage'),
    discardFiles: recordPaths('rollback'),
  });
  registerAllCommands({ subscriptions: [] }, {
    ctx,
    commitPanel: {}, branchesProvider: {}, shelfProvider: {}, sidebarLog: {}, panelLog: {},
    logManager: { openTab: async (_repo, _scope, opts) => { history = opts; } },
    blame: {}, output: {},
  });
  await vscodeMock.commands.registered.get('ideaGit.stage')(vscodeMock.Uri.file(file));
  await vscodeMock.commands.registered.get('ideaGit.unstage')(vscodeMock.Uri.file(file));
  await vscodeMock.commands.registered.get('ideaGit.rollbackFile')(vscodeMock.Uri.file(file));
  await vscodeMock.commands.registered.get('ideaGit.diffHead')(vscodeMock.Uri.file(file));
  await vscodeMock.commands.registered.get('ideaGit.fileHistory')(vscodeMock.Uri.file(file));
  const repoForBlame = await ctx.repoForFile(file);
  const relativeForBlame = repoRelativePath(repoForBlame.root, file);
  await repoForBlame.getBlame(relativeForBlame);
  for (const action of ['stage', 'unstage', 'rollback']) assert.deepEqual(pathsByAction[action], ['deep/nested/file.txt'], action);
  assert.equal(history.paths, 'deep/nested/file.txt');
  assert.equal(blameArgs, 'deep/nested/file.txt');
  const diff = executedCommands.find(([command]) => command === 'vscode.diff');
  assert.ok(diff, JSON.stringify(executedCommands));
  assert.ok(decodeURIComponent(diff[1].path).endsWith('/deep/nested/file.txt'));
  assert.ok(new URLSearchParams(diff[1].query).get('path') === 'deep/nested/file.txt');
  const root = setupRepo();
  const targetList = ctx.createChangelist('stable lexical key');
  ctx.moveFilesToChangelist(root, ['a.txt'], targetList.id);
  assert.equal(ctx.getChangelistForFile(root, 'a.txt'), targetList.id);
  assert.equal(repoRelativePath(repo.root, file).startsWith('..'), false);
  vscodeMock.window.showWarningMessage = originalWarning;
  ctx.dispose();
});

test('file command resolution awaits dynamic repository discovery', async () => {
  const repoRoot = setupRepo();
  const deepFile = path.join(repoRoot, 'deep', 'nested', 'file.txt');
  fs.mkdirSync(path.dirname(deepFile), { recursive: true });
  fs.writeFileSync(deepFile, 'content\n');
  const ctx = new GitContext({ workspaceState: { get: (_k, fallback) => fallback } });
  ctx.repos = [];
  let called = 0;
  const originalEnsure = ctx.ensureRepoForFile.bind(ctx);
  ctx.ensureRepoForFile = async (fsPath) => { called += 1; return originalEnsure(fsPath); };
  let opened;
  const extCtx = { subscriptions: [] };
  const registerAllCommands = loadCommands();
  registerAllCommands(extCtx, {
    ctx,
    commitPanel: {}, branchesProvider: {}, shelfProvider: {}, sidebarLog: {}, panelLog: {},
    logManager: { openTab: async (repo, scope, options) => { opened = { repo, scope, options }; } },
    blame: {}, output: {},
  });
  await vscodeMock.commands.registered.get('ideaGit.fileHistory')(vscodeMock.Uri.file(deepFile));
  assert.equal(called, 1);
  assert.equal(opened.repo.root, repoRoot, 'the dynamically discovered repository keeps its lexical root');
  assert.equal(opened.options.paths, 'deep/nested/file.txt');
  ctx.dispose();
});

test('findRepoRoot stops at the home directory and uses the containing directory for git', async () => {
  const ctx = new GitContext({ workspaceState: { get: (_k, fallback) => fallback } });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-home-'));
  git(home, 'init');
  const file = path.join(home, 'work', 'x.txt');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'x\n');
  assert.equal(await ctx.findRepoRoot(file, { homeDir: home }), null);
  const workspace = path.join(home, 'work');
  const outside = path.join(path.dirname(home), `${path.basename(home)}-outside`);
  fs.mkdirSync(outside, { recursive: true });
  assert.equal(await ctx.findRepoRoot(path.join(workspace, 'x.txt'), { workspaceFolders: [workspace], homeDir: outside }), null);
  ctx.dispose();
});

test('Windows path comparisons normalize drive letter, case, spaces and Chinese text', () => {
  assert.equal(normalizePathForComparison('C:\\Work\\My Repo', 'win32'), 'c:\\work\\my repo');
  assert.equal(normalizePathForComparison('', 'win32'), '');
  assert.equal(isSameOrChildPath('', 'C:\\Work\\file.txt', 'win32'), false);
  assert.ok(isSameOrChildPath('C:\\Work\\My Repo', 'c:\\work\\my repo\\中文 目录\\file.txt', 'win32'));
  assert.ok(isSameOrChildPath('d:/多仓 库/目标', 'D:\\多仓 库\\目标\\src\\a.js', 'win32'));
  assert.equal(isSameOrChildPath('C:\\Work\\RepoA', 'c:\\work\\repo-ab\\file.txt', 'win32'), false);
});

test('an explicit platform selects the matching path flavour', () => {
  // The named platform wins over the host: linux and darwin stay posix.
  assert.equal(normalizePathForComparison('/Repo/A.txt', 'linux'), '/Repo/A.txt');
  assert.equal(normalizePathForComparison('/Repo/A.txt', 'darwin'), '/Repo/A.txt');
  assert.ok(isSameOrChildPath('/repo', '/repo/sub/file.txt', 'linux'));
  assert.ok(isSameOrChildPath('/repo', '/repo', 'linux'));
  assert.equal(isSameOrChildPath('/repo', '/repo-other/file.txt', 'linux'), false);
  assert.ok(isSameOrChildPath('/repo', '/repo/sub/file.txt', 'darwin'));
  assert.equal(isSameOrChildPath('/repo', '/repo-other/file.txt', 'darwin'), false);
  // An unknown platform keeps the host path module instead of guessing.
  assert.equal(normalizePathForComparison('some/rel/path', 'plan9'), path.resolve('some/rel/path'));
  assert.ok(isSameOrChildPath('some/dir', path.join('some', 'dir', 'nested', 'file.txt'), 'plan9'));
});

test('path normalization refreshes when a nonexistent path becomes a symlink', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-path-'));
  const target = path.join(root, 'target');
  const link = path.join(root, 'link');
  fs.mkdirSync(target);
  // The comparison form is lower cased on Windows, so the expectation is too.
  const expected = (value) => (process.platform === 'win32' ? value.replace(/\//g, '\\').toLowerCase() : value);
  assert.equal(normalizePathForComparison(link), expected(link));
  if (!makeSymlink(target, link, t)) return;
  assert.equal(normalizePathForComparison(link), expected(fs.realpathSync(target)));
});

test('every declared command is registered exactly once in src/commands.js', () => {
  const source = fs.readFileSync(require.resolve('../src/commands'), 'utf8');
  const registered = new Set(Array.from(source.matchAll(/reg\('(ideaGit\.[A-Za-z0-9_]+)'/g)).map((m) => m[1]));
  const declared = pkg.contributes.commands.map((c) => c.command);
  for (const command of declared) {
    assert.ok(registered.has(command), `command declared but not registered: ${command}`);
  }
  for (const command of registered) {
    assert.ok(declared.includes(command), `command registered but not declared: ${command}`);
  }
});

test('commitFile focuses the target file in the commit panel', () => {
  const source = fs.readFileSync(require.resolve('../src/commands'), 'utf8');
  const start = source.indexOf("reg('ideaGit.commitFile'");
  assert.ok(start >= 0);
  const body = source.slice(start, source.indexOf("reg('", start + 10));
  assert.ok(body.includes('focusFilesForCommit'), 'commitFile must call focusFilesForCommit');
});

test('context menus require a file resource and keybindings keep the IDEA flag', () => {
  for (const menu of ['editor/context', 'explorer/context', 'editor/title/context']) {
    for (const item of pkg.contributes.menus[menu]) {
      if (item.submenu === 'ideaGit.fileMenu') {
        assert.ok(item.when.includes('resourceScheme == file'), `${menu} submenu needs resourceScheme == file`);
      }
    }
  }
  for (const entry of pkg.contributes.keybindings) {
    if (entry.command === 'ideaGit.stage' || entry.command === 'ideaGit.rollbackFile') {
      assert.ok(entry.when.includes('config.ideaGit.useIdeaKeybindings'), `${entry.command} missing IDEA keybinding flag`);
    }
  }
});

test('selection history requires a selection and clone is reachable without a repository', () => {
  const selection = pkg.contributes.menus['ideaGit.fileMenu'].find((item) => item.command === 'ideaGit.fileHistorySelection');
  assert.ok(selection.when.includes('editorHasSelection'));
});

test('Git submenu reachability evaluates each parent and child context gate', () => {
  const evaluate = (expression, values) => {
    const evaluateOr = (part) => part.split('||').some((alternative) => {
      const atom = alternative.trim();
      if (atom.startsWith('!')) return !values[atom.slice(1).trim()];
      const equal = atom.match(/^(\S+)\s*==\s*(\S+)$/);
      return equal ? values[equal[1]] === equal[2] : Boolean(values[atom]);
    });
    return expression.split('&&').every(evaluateOr);
  };
  const reachable = (item, values) => ['editor/context', 'explorer/context', 'editor/title/context']
    .some((menu) => {
      const parent = pkg.contributes.menus[menu].find((entry) => entry.submenu === 'ideaGit.fileMenu');
      return evaluate(parent.when, values) && evaluate(item.when, values);
    });
  const fileWithoutRepo = { resourceScheme: 'file', 'ideaGit.repository': false, editorTextFocus: true, editorHasSelection: true };
  const fileWithRepo = { ...fileWithoutRepo, 'ideaGit.repository': true };
  const clone = pkg.contributes.menus['ideaGit.fileMenu'].find((item) => item.command === 'ideaGit.cloneRepo');
  assert.equal(reachable(clone, fileWithoutRepo), true);
  assert.equal(reachable(clone, fileWithRepo), false);
  for (const item of pkg.contributes.menus['ideaGit.fileMenu'].filter((entry) => entry !== clone)) {
    assert.equal(reachable(item, fileWithRepo), true, `${item.command} must be reachable in a file repository`);
    assert.equal(reachable(item, fileWithoutRepo), false, `${item.command} must not bypass its repository gate`);
  }
  assert.equal(reachable(clone, { ...fileWithoutRepo, resourceScheme: 'untitled' }), false, 'the parent must block every child');
  for (const menu of ['editor/context', 'explorer/context', 'editor/title/context']) {
    const parent = pkg.contributes.menus[menu].find((item) => item.submenu === 'ideaGit.fileMenu');
    assert.equal(evaluate(parent.when, fileWithoutRepo), true);
  }
});

test('missing repoRoot produces a warning and no push dialog', async () => {
  const warnings = [];
  vscodeMock.window.showWarningMessage = (message) => { warnings.push(message); };
  const repo = { root: '/repo', state: { branch: 'main', refs: { local: [], remote: [], tags: [] } } };
  const registerAllCommands = loadCommands();
  registerAllCommands({ subscriptions: [] }, {
    ctx: { repos: [repo], activeRepo: repo },
    commitPanel: {}, branchesProvider: {}, shelfProvider: {}, sidebarLog: {}, panelLog: {}, logManager: {}, blame: {}, output: {},
  });
  const result = await vscodeMock.commands.registered.get('ideaGit.branchMerge')({ repoRoot: '/removed' });
  assert.equal(result, undefined);
  assert.equal(warnings.length, 1);
  assert.ok(executedCommands.every(([command]) => command !== 'git.merge'));
  const beforeDialogs = executedCommands.length;
  await vscodeMock.commands.registered.get('ideaGit.push')({ repoRoot: '/removed' });
  assert.equal(warnings.length, 2);
  assert.equal(executedCommands.length, beforeDialogs);
  assert.equal(vscodeMock.window.createdPanels, 0, 'no push dialog was opened');
});

test('commands without a repository report the missing repository once', async () => {
  const warnings = [];
  const infos = [];
  vscodeMock.window.showWarningMessage = (message) => { warnings.push(message); };
  vscodeMock.window.showInformationMessage = (message) => { infos.push(message); };
  const registerAllCommands = loadCommands();
  registerAllCommands({ subscriptions: [] }, {
    ctx: { repos: [], activeRepo: null, repoForFile: async () => null },
    commitPanel: {}, branchesProvider: {}, shelfProvider: {}, sidebarLog: {}, panelLog: {}, logManager: {}, blame: {}, output: {},
  });
  await vscodeMock.commands.registered.get('ideaGit.push')();
  await vscodeMock.commands.registered.get('ideaGit.pull')();
  assert.equal(infos.length, 2, 'every repository-less command reports the missing repository');
  assert.equal(warnings.length, 0, 'no duplicate warning is shown');
  assert.equal(vscodeMock.window.createdPanels, 0, 'no dialog was opened');
});

test('file commands outside a repository warn exactly once', async () => {
  const warnings = [];
  vscodeMock.window.showWarningMessage = (message) => { warnings.push(message); };
  const registerAllCommands = loadCommands();
  const ctx = {
    repos: [],
    activeRepo: null,
    repoForFile: async () => null,
    ensureRepoForFile: async () => null,
  };
  registerAllCommands({ subscriptions: [] }, {
    ctx,
    commitPanel: {}, branchesProvider: {}, shelfProvider: {}, sidebarLog: {}, panelLog: {}, logManager: {}, blame: {}, output: {},
  });
  await vscodeMock.commands.registered.get('ideaGit.stage')(vscodeMock.Uri.file('/tmp/not-a-repo/file.txt'));
  assert.equal(warnings.length, 1, 'the file command warns once');
  assert.ok(warnings[0].length > 0);
});

test('activation refreshes all views when a dynamic repository is registered', async () => {
  const providers = new Map();
  const registrations = [];
  const refreshEvents = [];
  let ctx;
  const contextPath = require.resolve('../src/context');
  const originalContext = require.cache[contextPath]?.exports;
  require.cache[contextPath] = {
    id: contextPath, filename: contextPath, loaded: true,
    exports: { ...originalContext, GitContext: class extends GitContext {
      constructor(...args) { super(...args); ctx = this; }
    } },
  };
  vscodeMock.EventEmitter = class { constructor() { this.event = () => {}; } fire() {} };
  vscodeMock.workspace.workspaceFolders = [];
  vscodeMock.workspace.registerTextDocumentContentProvider = () => ({ dispose() {} });
  vscodeMock.workspace.onDidChangeWorkspaceFolders = () => ({ dispose() {} });
  vscodeMock.workspace.onDidSaveTextDocument = () => ({ dispose() {} });
  vscodeMock.window.registerFileDecorationProvider = () => ({ dispose() {} });
  vscodeMock.window.registerWebviewViewProvider = (id, provider) => { providers.set(id, provider); registrations.push(id); return { dispose() {} }; };
  vscodeMock.window.registerTreeDataProvider = () => ({ dispose() {} });
  vscodeMock.window.onDidChangeActiveTextEditor = () => ({ dispose() {} });
  vscodeMock.window.onDidChangeTextEditorSelection = () => ({ dispose() {} });
  vscodeMock.window.onDidChangeWindowState = () => ({ dispose() {} });
  vscodeMock.window.createOutputChannel = () => ({ appendLine() {}, show() {}, dispose() {} });
  vscodeMock.window.createTextEditorDecorationType = () => ({ dispose() {} });
  vscodeMock.window.createStatusBarItem = () => ({ show() {}, hide() {}, dispose() {} });
  vscodeMock.StatusBarAlignment = { Left: 1 };
  vscodeMock.ThemeColor = class {};
  vscodeMock.MarkdownString = class {};
  const originalSetInterval = global.setInterval;
  global.setInterval = () => ({ unref() {} });
  const activate = loadExtension();
  const subscription = { dispose() {} };
  const extCtx = { subscriptions: [subscription] };
  await activate(extCtx);
  const sidebarLog = providers.get('ideaGit.log');
  const panelLog = providers.get('ideaGit.panelLog');
  assert.ok(sidebarLog && panelLog && registrations.length === 3);
  sidebarLog.refresh = () => refreshEvents.push('sidebar');
  panelLog.refresh = () => refreshEvents.push('panel');
  const repoRoot = setupRepo();
  ctx.registerRepo(repoRoot);
  assert.ok(refreshEvents.includes('sidebar') && refreshEvents.includes('panel'));
  assert.ok(extCtx.subscriptions.length > 1);
  let activeEvents = 0;
  ctx.on('activeRepoChanged', () => { activeEvents += 1; });
  ctx.activeRepo = null;
  ctx.registerRepo(`${repoRoot}-second`);
  assert.equal(activeEvents, 1);
  global.setInterval = originalSetInterval;
  delete require.cache[contextPath];
  if (originalContext && require.cache[contextPath]) require.cache[contextPath].exports = originalContext;
});

test('activation passes the bottom panel log provider to the commands', async () => {
  const providers = new Map();
  let capturedServices = null;
  const commandsPath = require.resolve('../src/commands');
  const originalCommands = require.cache[commandsPath];
  const extensionPath = require.resolve('../src/extension');
  const originalExtension = require.cache[extensionPath];
  delete require.cache[extensionPath];
  require.cache[commandsPath] = {
    id: commandsPath, filename: commandsPath, loaded: true,
    exports: { registerAllCommands: (_extCtx, services) => { capturedServices = services; } },
  };
  const viewPath = require.resolve('../src/views/logView');
  const originalView = require.cache[viewPath];
  require.cache[viewPath] = {
    id: viewPath, filename: viewPath, loaded: true,
    exports: { SidebarLogViewProvider: class { refresh() {} } },
  };
  vscodeMock.EventEmitter = class { constructor() { this.event = () => {}; } fire() {} };
  vscodeMock.workspace.workspaceFolders = [];
  vscodeMock.workspace.registerTextDocumentContentProvider = () => ({ dispose() {} });
  vscodeMock.workspace.onDidChangeWorkspaceFolders = () => ({ dispose() {} });
  vscodeMock.workspace.onDidSaveTextDocument = () => ({ dispose() {} });
  vscodeMock.window.registerFileDecorationProvider = () => ({ dispose() {} });
  vscodeMock.window.registerWebviewViewProvider = (id, provider) => { providers.set(id, provider); return { dispose() {} }; };
  vscodeMock.window.registerTreeDataProvider = () => ({ dispose() {} });
  vscodeMock.window.onDidChangeActiveTextEditor = () => ({ dispose() {} });
  vscodeMock.window.onDidChangeTextEditorSelection = () => ({ dispose() {} });
  vscodeMock.window.onDidChangeWindowState = () => ({ dispose() {} });
  vscodeMock.window.createOutputChannel = () => ({ appendLine() {}, show() {}, dispose() {} });
  vscodeMock.window.createTextEditorDecorationType = () => ({ dispose() {} });
  vscodeMock.window.createStatusBarItem = () => ({ show() {}, hide() {}, dispose() {} });
  vscodeMock.StatusBarAlignment = { Left: 1 };
  vscodeMock.ThemeColor = class {};
  vscodeMock.MarkdownString = class {};
  const originalSetInterval = global.setInterval;
  global.setInterval = () => ({ unref() {} });
  try {
    const activate = loadExtension();
    await activate({ subscriptions: [] });
    assert.ok(capturedServices, 'the commands are registered with services');
    assert.ok(capturedServices.panelLog, 'the bottom panel log provider is passed to the commands');
    assert.equal(capturedServices.panelLog, providers.get('ideaGit.panelLog'));
  } finally {
    global.setInterval = originalSetInterval;
    delete require.cache[commandsPath];
    if (originalCommands) require.cache[commandsPath] = originalCommands;
    delete require.cache[extensionPath];
    if (originalExtension) require.cache[extensionPath] = originalExtension;
    delete require.cache[viewPath];
    if (originalView) require.cache[viewPath] = originalView;
  }
});

test('the bottom panel log uses its own filtered context key', async () => {
  const contextCalls = [];
  const viewPath = require.resolve('../src/views/logView');
  delete require.cache[viewPath];
  const originalExecute = vscodeMock.commands.executeCommand;
  vscodeMock.commands.executeCommand = async (...args) => {
    contextCalls.push(args);
    return undefined;
  };
  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') return vscodeMock;
    return originalLoad.call(this, request, parent, isMain);
  };
  let SidebarLogViewProvider;
  try {
    ({ SidebarLogViewProvider } = require('../src/views/logView'));
  } finally {
    Module._load = originalLoad;
  }
  const ctx = { repos: [], activeRepo: null, _loadState: (_key, fallback) => fallback };
  try {
    const panel = new SidebarLogViewProvider(ctx, true);
    panel.setFilter({ text: 'needle' });
  } finally {
    Module._load = originalLoad;
    vscodeMock.commands.executeCommand = originalExecute;
  }
  const panelKeys = contextCalls.filter(([command]) => command === 'setContext').map(([, key]) => key);
  assert.ok(panelKeys.includes('ideaGit.panelLogFiltered'), 'the panel sets its own context key');
  assert.equal(panelKeys.includes('ideaGit.logFiltered'), false, 'the panel does not touch the sidebar key');
});

test('passive inline blame stays silent while an explicit annotate warns', async () => {
  const warnings = [];
  vscodeMock.window.showWarningMessage = (message) => { warnings.push(message); };
  const blamePath = require.resolve('../src/ui/blame');
  delete require.cache[blamePath];
  const originalExecute = vscodeMock.commands.executeCommand;
  vscodeMock.commands.executeCommand = async () => undefined;
  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') return vscodeMock;
    return originalLoad.call(this, request, parent, isMain);
  };
  let IdeaBlameController;
  try {
    ({ IdeaBlameController } = require('../src/ui/blame'));
  } finally {
    Module._load = originalLoad;
    vscodeMock.commands.executeCommand = originalExecute;
  }
  const controller = new IdeaBlameController({ repoForFile: async () => null });
  const editor = {
    document: { uri: vscodeMock.Uri.file('/tmp/no-repo/file.txt'), lineCount: 10, isClosed: false },
    selection: { active: { line: 2 } },
    setDecorations() {},
  };
  await controller.updateCaretBlame(editor, true);
  assert.equal(warnings.length, 0, 'the passive inline blame never warns');
  await controller.toggleAnnotateFile(editor);
  assert.equal(warnings.length, 1, 'the explicit annotate warns once');
  await controller.toggleAnnotateFile(editor);
  assert.equal(warnings.length, 1, 'the warning is not repeated for the same file');
});

test('English reset titles retain their mode qualifiers', () => {
  assert.equal(en['cmd.ideaGit.commitAmend'], 'Commit (Amend)');
  assert.ok(en['cmd.ideaGit.commitReword'].includes('(Reword)'));
  for (const mode of ['Soft', 'Mixed', 'Keep', 'Hard']) {
    assert.ok(en[`cmd.ideaGit.commitReset${mode}`].includes(`(${mode})`));
  }
});

test('selection history parser splits commits on the NUL separator', () => {
  const stdout = [
    '\x00abc1234\x1fAlice\x1f2024-01-01T10:00:00Z\x1ffirst subject',
    'diff --git a/a.txt b/a.txt',
    '+line',
    '\x00def5678\x1fBob\x1f2024-02-01T10:00:00Z\x1fsecond subject',
    'diff --git a/a.txt b/a.txt',
    '-line',
  ].join('\n');
  const commits = parseSelectionHistory(stdout);
  assert.equal(commits.length, 2);
  assert.equal(commits[0].sha, 'abc1234');
  assert.equal(commits[0].author, 'Alice');
  assert.equal(commits[0].subject, 'first subject');
  assert.ok(commits[0].diff.startsWith('diff --git'));
  assert.equal(commits[1].sha, 'def5678');
  assert.ok(commits[1].diff.includes('-line'));
});

test('P2 commands are registered and declared with bilingual titles', () => {
  const declared = new Set(pkg.contributes.commands.map((c) => c.command));
  for (const id of ['compareVersions', 'revertSelectedChanges', 'blameOptions', 'shelfUnshelve', 'shelfDrop']) {
    assert.ok(declared.has(`ideaGit.${id}`), `missing command ideaGit.${id}`);
    assert.ok(en[`cmd.ideaGit.${id}`], `missing en title for ${id}`);
    assert.ok(zh[`cmd.ideaGit.${id}`], `missing zh title for ${id}`);
  }
  const source = fs.readFileSync(require.resolve('../src/commands'), 'utf8');
  assert.ok(source.includes("reg('ideaGit.compareVersions'"));
  assert.ok(source.includes("reg('ideaGit.revertSelectedChanges'"));
  assert.ok(source.includes('git.openMergeEditor'));
  assert.ok(source.includes('merge-conflict.accept.all-both'));
});

test('blame heatmap colors age and author modes', () => {
  const blame = fs.readFileSync(require.resolve('../src/ui/blame'), 'utf8');
  assert.ok(blame.includes('blameColor'));
  assert.ok(blame.includes("mode === 'author'"));
  const repo = fs.readFileSync(require.resolve('../src/git/repo'), 'utf8');
  assert.ok(repo.includes("'blameDetectMoves'"));
  assert.ok(repo.includes("'blameDetectCopies'"));
});

test('shelf stores a standard patch and restores untracked state', async (t) => {
  const root = setupRepo();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = new Repo(root);
  await repo.refresh();
  fs.writeFileSync(path.join(root, 'a.txt'), 'one\nchanged\n');
  fs.writeFileSync(path.join(root, 'new.txt'), 'brand new\n');
  const entry = await shelfStore.shelve(repo, 'review shelf', [], true, { confirm: async () => true });
  assert.ok(entry, 'shelve entry created');
  const patch = fs.readFileSync(path.join(shelfStore.shelfDir(repo), entry.patchName), 'utf8');
  assert.ok(patch.includes('b/new.txt'), 'patch must use standard b/ headers');
  assert.ok(patch.includes('b/a.txt'));
  assert.equal(fs.existsSync(path.join(root, 'new.txt')), false, 'untracked file removed from worktree');
  const files = await shelfStore.files(repo, entry.id);
  const newFile = files.find((f) => f.path === 'new.txt');
  assert.ok(newFile && newFile.status === 'A', 'new file status must be A');
  const trackedFile = files.find((f) => f.path === 'a.txt');
  assert.ok(trackedFile && trackedFile.status === 'M', 'modified file status must be M');
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8').includes('changed'), false, 'tracked change moved out of the worktree');
});

test('compare model separates exclusive commits and file differences', async (t) => {
  const root = setupRepo();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  git(root, 'checkout', '-b', 'other');
  fs.writeFileSync(path.join(root, 'other.txt'), 'other\n');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'other only');
  git(root, 'checkout', BASE_BRANCH);
  fs.writeFileSync(path.join(root, 'a.txt'), 'one\ncurrent\n');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'current only');
  const repo = new Repo(root);
  await repo.refresh();
  const model = await buildCompareModel(repo, BASE_BRANCH, 'other');
  assert.deepEqual(model.left.map((c) => c.subject), ['current only']);
  assert.deepEqual(model.right.map((c) => c.subject), ['other only']);
  assert.ok(model.files.some((f) => f.path === 'a.txt'));
  assert.ok(model.files.some((f) => f.path === 'other.txt'));
});

test('revert selected changes only touches the chosen file', async (t) => {
  const root = setupRepo();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'a.txt'), 'one\nchanged\n');
  fs.writeFileSync(path.join(root, 'b.txt'), 'one\nchanged\n');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'touch both');
  const repo = new Repo(root);
  await repo.refresh();
  await actions.revertCommitFile(repo, repo.state.headOid, 'a.txt');
  assert.ok(!fs.readFileSync(path.join(root, 'a.txt'), 'utf8').includes('changed'));
  assert.ok(fs.readFileSync(path.join(root, 'b.txt'), 'utf8').includes('changed'));
});

test('the log panel html renders one API call and a parsable client script', () => {
  const vm = require('vm');
  const html = renderLogHtml('nonce-test');
  assert.ok(!/^\+  <\/script>/m.test(html), 'the inline script must not contain a stray template marker');
  const apiCalls = (html.match(/acquireVsCodeApi\(\)/g) || []).length;
  assert.equal(apiCalls, 1, 'the webview must acquire the VS Code API exactly once');
  assert.doesNotThrow(() => new vm.Script(`(${LOG_CLIENT_JS})();`), 'the log client script must be valid JavaScript');
});

test('the log session ignores stale responses and reports hasMore', async () => {
  const pending = [];
  const repo = {
    root: '/fake/repo',
    name: 'repo',
    state: { branch: 'main', headOid: 'a'.repeat(40), ahead: 0, behind: 0, refs: { local: [], remote: [], tags: [] } },
    getLog: () => new Promise((resolve) => pending.push(resolve)),
  };
  const messages = [];
  const session = new LogSession({ isFavoriteBranch: () => false, _loadState: () => ({}) }, { postMessage: (m) => messages.push(m) }, [repo], { branch: '__ALL__' });
  const first = session.push();
  const second = session.push();
  assert.equal(pending.length, 2);
  const commit = (sha) => ({ sha, subject: sha, authorName: 'T', authorDate: '2024-01-01T00:00:00Z', commitDate: '2024-01-01T00:00:00Z', parents: [], refs: [] });
  pending[1]([commit('b'.repeat(40))]);
  await second;
  pending[0]([commit('a'.repeat(40))]);
  await first;
  assert.equal(messages.length, 1, 'the stale response must not overwrite the newer one');
  assert.equal(messages[0].commits[0].sha, 'b'.repeat(40));
  assert.equal(typeof messages[0].hasMore, 'boolean', 'the data message carries the hasMore flag');
});

test('the runtime i18n dictionaries expose the same keys in both locales', () => {
  const { DICT } = require('../src/i18n');
  const enKeys = Object.keys(DICT.en).sort();
  const zhKeys = Object.keys(DICT.zh).sort();
  assert.deepEqual(enKeys, zhKeys);
});

test('the log panel routes every file level message to a command', async () => {
  const repo = {
    root: '/fake/repo',
    name: 'repo',
    state: { branch: 'main', headOid: 'a'.repeat(40), ahead: 0, behind: 0, refs: { local: [], remote: [], tags: [] } },
    getLog: async () => [],
    getCommitFiles: async () => [{ path: 'a.txt', status: 'M' }],
    getCommitBody: async () => 'message',
    getBranchesContaining: async () => ['main'],
    getAuthors: async () => [],
  };
  const session = new LogSession({ isFavoriteBranch: () => false, _loadState: () => ({}) }, { postMessage: () => undefined }, [repo], { branch: '__ALL__' });
  executedCommands.length = 0;
  const file = { path: 'a.txt', status: 'M' };
  await session.handle({ type: 'diffCommitFile', repoRoot: repo.root, sha: 'a'.repeat(40), file });
  await session.handle({ type: 'revertSelectedChanges', repoRoot: repo.root, sha: 'a'.repeat(40), file });
  await session.handle({ type: 'cherryPickFile', repoRoot: repo.root, sha: 'a'.repeat(40), file });
  await session.handle({ type: 'getFileFromRev', repoRoot: repo.root, sha: 'a'.repeat(40), file });
  await session.handle({ type: 'fileHistory', repoRoot: repo.root, sha: 'a'.repeat(40), file });
  const commands = executedCommands.map((args) => args[0]);
  for (const expected of ['ideaGit.diffCommitFile', 'ideaGit.revertSelectedChanges', 'ideaGit.commitCherryPickFiles', 'ideaGit.branchGetFile', 'ideaGit.fileHistory']) {
    assert.ok(commands.includes(expected), `missing command execution: ${expected}`);
  }
});

test('the commit details contain author time, committer, branches and the file tree', async () => {
  const repo = {
    root: '/fake/repo',
    name: 'repo',
    state: { branch: 'main', headOid: 'a'.repeat(40), ahead: 0, behind: 0, refs: { local: [], remote: [], tags: [] } },
    getCommitFiles: async () => [{ path: 'src/a.txt', status: 'M' }],
    getCommitBody: async () => 'the body',
    getBranchesContaining: async () => ['main', 'feature'],
    getLog: async () => [{
      sha: 'a'.repeat(40),
      subject: 'subject',
      authorName: 'Author',
      committerName: 'Committer',
      authorDate: '2024-01-01T00:00:00Z',
      commitDate: '2024-01-02T00:00:00Z',
      differentCommitter: true,
      parents: [],
      refs: [],
    }],
  };
  const messages = [];
  const session = new LogSession({ isFavoriteBranch: () => false, _loadState: () => ({}) }, { postMessage: (m) => messages.push(m) }, [repo], { branch: '__ALL__' });
  await session.handle({ type: 'selectCommit', repoRoot: repo.root, sha: 'a'.repeat(40) });
  const details = messages.find((m) => m.type === 'details');
  assert.ok(details, 'a details message is sent');
  assert.ok(details.detail.authorDateStr, 'the author time is part of the details');
  assert.equal(details.detail.differentCommitter, true);
  assert.equal(details.detail.committerName, 'Committer');
  assert.deepEqual(details.detail.branches, ['main', 'feature']);
  assert.ok(details.detail.fileTree, 'the file tree is part of the details');
  assert.equal(details.detail.fileTree.children.length, 1);
});

Module._load = originalLoad;

test('v1.1.6 committing a single file keeps only that file checked', async () => {
  const { CommitPanelProvider } = require('../src/views/commitPanel');
  const repo = {
    root: '/repo',
    name: 'repo',
    state: { entries: [], branch: 'main', operation: 'none', refs: { local: [], remote: [], tags: [] } },
  };
  const ctx = {
    repos: [repo],
    getChangelists: () => ({ activeId: 'default', lists: [{ id: 'default', name: 'Changes', comment: '' }], assignments: {} }),
    refreshAll: async () => {
      repo.state.entries = [
        { path: 'a.txt', status: 'M', untracked: false, ignored: false },
        { path: 'b.txt', status: 'M', untracked: false, ignored: false },
      ];
    },
  };
  const provider = new CommitPanelProvider(ctx);
  const posted = [];
  provider._view = { show() {}, webview: { postMessage: (msg) => posted.push(msg) } };
  await provider.focusFilesForCommit([{ repoRoot: '/repo', relPath: 'a.txt' }]);
  const focus = posted.find((msg) => msg.type === 'focusFiles');
  assert.ok(focus, 'the focus message is sent');
  assert.equal(focus.exclusive, true, 'committing a single file is exclusive');
  assert.deepEqual(focus.ids, ['/repo::a.txt'], 'only the requested file is focused');
});

test('v1.1.6 the commit panel clears the other checked files when focusing a single file', () => {
  const source = fs.readFileSync(require.resolve('../src/views/commitPanel'), 'utf8');
  const client = source.slice(source.indexOf('const COMMIT_CLIENT_JS = `'), source.indexOf('</script>'));
  const handler = focusFilesHandler(client);
  assert.ok(handler.includes('state.checked = new Set()'), 'focusing a file clears the other checked files');
  assert.ok(handler.includes('exclusive'), 'the handler honours the exclusive flag');
  const cleared = handler.indexOf('state.checked = new Set()');
  const checked = handler.indexOf('state.checked.add(id)');
  assert.ok(cleared >= 0 && checked > cleared, 'the other checked files are cleared before the focused file is checked');
});

test('v1.1.6 the commit panel keeps the other checked files when the caller opts out', async () => {
  const { CommitPanelProvider } = require('../src/views/commitPanel');
  const repo = {
    root: '/repo',
    name: 'repo',
    state: { entries: [], branch: 'main', operation: 'none', refs: { local: [], remote: [], tags: [] } },
  };
  const ctx = {
    repos: [repo],
    getChangelists: () => ({ activeId: 'default', lists: [{ id: 'default', name: 'Changes', comment: '' }], assignments: {} }),
    refreshAll: async () => {
      repo.state.entries = [
        { path: 'a.txt', status: 'M', untracked: false, ignored: false },
        { path: 'b.txt', status: 'M', untracked: false, ignored: false },
      ];
    },
  };
  const provider = new CommitPanelProvider(ctx);
  const posted = [];
  provider._view = { show() {}, webview: { postMessage: (msg) => posted.push(msg) } };
  await provider.focusFilesForCommit([{ repoRoot: '/repo', relPath: 'a.txt' }], { exclusive: false });
  const focus = posted.find((msg) => msg.type === 'focusFiles');
  assert.ok(focus, 'the focus message is sent');
  assert.equal(focus.exclusive, false, 'a caller can ask for the other checked files to be kept');
});

test('v1.1.6 the commit panel honours the exclusive flag in the webview handler', () => {
  const source = fs.readFileSync(require.resolve('../src/views/commitPanel'), 'utf8');
  const client = source.slice(source.indexOf('const COMMIT_CLIENT_JS = `'), source.indexOf('</script>'));
  const handler = focusFilesHandler(client);
  assert.ok(handler.includes('msg.exclusive !== false'), 'the exclusive flag decides whether the selection is cleared');
});

test('v1.1.6 the exclusive option survives until the webview is ready', async () => {
  const { CommitPanelProvider } = require('../src/views/commitPanel');
  const repo = {
    root: '/repo',
    name: 'repo',
    state: { entries: [], branch: 'main', operation: 'none', refs: { local: [], remote: [], tags: [] } },
  };
  const ctx = {
    repos: [repo],
    getChangelists: () => ({ activeId: 'default', lists: [{ id: 'default', name: 'Changes', comment: '' }], assignments: {} }),
    refreshAll: async () => {
      repo.state.entries = [{ path: 'a.txt', status: 'M', untracked: false, ignored: false }];
    },
  };
  const provider = new CommitPanelProvider(ctx);
  // The webview is not there yet, so the request has to wait for it.
  await provider.focusFilesForCommit([{ repoRoot: '/repo', relPath: 'a.txt' }], { exclusive: false });
  assert.ok(provider._pendingFocusFiles, 'the request waits for the webview');
  assert.equal(provider._pendingFocusOptions && provider._pendingFocusOptions.exclusive, false, 'the option waits with the request');
  const posted = [];
  provider.resolveWebviewView({
    show: () => {},
    webview: {
      options: {},
      html: '',
      postMessage: (msg) => posted.push(msg),
      onDidReceiveMessage: () => ({ dispose() {} }),
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  const focus = posted.find((msg) => msg.type === 'focusFiles');
  assert.ok(focus, 'the request is replayed once the webview is there');
  assert.equal(focus.exclusive, false, 'the opt out survives the wait');
});
