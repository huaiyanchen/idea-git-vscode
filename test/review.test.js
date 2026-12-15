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
    showInputBox: async () => undefined,
    showQuickPick: async () => undefined,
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
  },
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
const { Repo } = require('../src/git/repo');
const actions = require('../src/git/actions');
const { LogSession, renderLogHtml, LOG_CLIENT_JS } = require('../src/ui/logPanel');
const { GitContext } = require('../src/context');
const { isSameOrChildPath, normalizePathForComparison } = require('../src/util');
Module._load = originalLoad;

function git(root, ...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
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

function loadCommands() {
  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') return vscodeMock;
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require('../src/commands').registerAllCommands;
  } finally {
    Module._load = originalLoad;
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

test('discoverRepos deduplicates symlinked workspace roots and emits an initial active repository', async () => {
  const repoRoot = setupRepo();
  const link = `${repoRoot}-link`;
  fs.symlinkSync(repoRoot, link, 'dir');
  const ctx = new GitContext({ workspaceState: { get: (_k, fallback) => fallback } });
  let activeEvents = 0;
  ctx.on('activeRepoChanged', () => { activeEvents += 1; });
  await ctx.discoverRepos([{ uri: { fsPath: repoRoot } }, { uri: { fsPath: link } }]);
  assert.equal(ctx.repos.length, 1);
  assert.equal(ctx.repos[0].root, fs.realpathSync(repoRoot));
  assert.equal(activeEvents, 1);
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
  assert.equal(opened.repo.root, fs.realpathSync(repoRoot));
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

test('selection history requires a selection and clone is offered when no repository exists', () => {
  const selection = pkg.contributes.menus['ideaGit.fileMenu'].find((item) => item.command === 'ideaGit.fileHistorySelection');
  const clone = pkg.contributes.menus['ideaGit.fileMenu'].find((item) => item.command === 'ideaGit.cloneRepo');
  assert.ok(selection.when.includes('editorHasSelection'));
  assert.equal(clone.when, '!ideaGit.repository');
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
