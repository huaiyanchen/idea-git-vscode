'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const Module = require('module');
const originalLoad = Module._load;

function git(root, ...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

function setupRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-perf-'));
  git(root, 'init');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(root, 'a.txt'), 'one\n');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'first');
  return root;
}

test('mapWithPool never runs more tasks than the limit', async () => {
  const { mapWithPool } = require('../src/git/cli');
  let running = 0;
  let peak = 0;
  const items = Array.from({ length: 12 }, (_, i) => i);
  const results = await mapWithPool(items, async (item) => {
    running += 1;
    peak = Math.max(peak, running);
    await new Promise((resolve) => setTimeout(resolve, 5));
    running -= 1;
    return item * 2;
  }, 4);
  assert.equal(peak, 4, 'the concurrency limit is honoured');
  assert.deepEqual(results, items.map((i) => i * 2));
});

test('runGit rejects with a timeout error when git does not answer', async () => {
  const { runGit, GitError } = require('../src/git/cli');
  await assert.rejects(
    () => runGit(process.cwd(), ['-c', 'alias.zzz=!sleep 5', 'zzz'], { timeout: 300 }),
    (err) => {
      assert.ok(err instanceof GitError);
      assert.equal(err.timedOut, true);
      assert.equal(err.code, 'ETIMEDOUT');
      return true;
    }
  );
});

test('runGit applies a longer default timeout to write commands', () => {
  const { defaultTimeoutFor, READ_TIMEOUT_MS, WRITE_TIMEOUT_MS, NETWORK_TIMEOUT_MS } = require('../src/git/cli');
  assert.equal(defaultTimeoutFor(['status', '--porcelain=v2']), READ_TIMEOUT_MS);
  assert.equal(defaultTimeoutFor(['commit', '-m', 'x']), WRITE_TIMEOUT_MS);
  assert.equal(defaultTimeoutFor(['push', 'origin', 'main']), NETWORK_TIMEOUT_MS);
  assert.ok(WRITE_TIMEOUT_MS > READ_TIMEOUT_MS);
  assert.ok(NETWORK_TIMEOUT_MS > WRITE_TIMEOUT_MS, 'a network transfer outlives a local write');
});

test('a repository refresh does not emit when nothing changed', async () => {
  const { Repo } = require('../src/git/repo');
  const root = setupRepo();
  try {
    const repo = new Repo(root);
    await repo.refresh();
    let changes = 0;
    repo.on('change', () => { changes += 1; });
    await repo.refresh();
    assert.equal(changes, 0, 'an unchanged state emits nothing');
    fs.writeFileSync(path.join(root, 'a.txt'), 'changed\n');
    await repo.refresh();
    assert.equal(changes, 1, 'a changed state emits once');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a failed refresh releases the refreshing flag', async () => {
  const { Repo } = require('../src/git/repo');
  const root = setupRepo();
  const cliPath = require.resolve('../src/git/cli');
  const repoPath = require.resolve('../src/git/repo');
  const originalCli = require.cache[cliPath].exports;
  const originalRepo = require.cache[repoPath];
  try {
    const repo = new Repo(root);
    await repo.refresh();
    require.cache[cliPath].exports = {
      ...originalCli,
      runGit: async () => { throw new originalCli.GitError('boom', { code: 1 }); },
    };
    delete require.cache[repoPath];
    const { Repo: BrokenRepo } = require('../src/git/repo');
    const broken = new BrokenRepo(root);
    await assert.rejects(() => broken.refresh());
    assert.equal(broken._refreshing, null, 'the refreshing flag is released after an error');
  } finally {
    require.cache[cliPath].exports = originalCli;
    delete require.cache[repoPath];
    if (originalRepo) require.cache[repoPath] = originalRepo;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('getAuthors aggregates with git shortlog and caches per head', async () => {
  const { Repo } = require('../src/git/repo');
  const root = setupRepo();
  try {
    const repo = new Repo(root);
    await repo.refresh();
    const authors = await repo.getAuthors();
    assert.equal(authors.length, 1);
    assert.equal(authors[0].name, 'Test');
    assert.equal(authors[0].email, 'test@example.com');
    assert.equal(authors[0].count, 1);
    const cached = await repo.getAuthors();
    assert.deepEqual(cached, authors, 'the second call uses the cache');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('getAuthors uses shortlog instead of a full log walk', async () => {
  const cliPath = require.resolve('../src/git/cli');
  const original = require.cache[cliPath].exports;
  const calls = [];
  require.cache[cliPath].exports = {
    ...original,
    runGit: async (cwd, args) => { calls.push(args); return { code: 0, stdout: '', stderr: '' }; },
  };
  delete require.cache[require.resolve('../src/git/repo')];
  const { Repo } = require('../src/git/repo');
  require.cache[cliPath].exports = original;
  const repo = new Repo(process.cwd());
  await repo.getAuthors();
  assert.ok(calls.some((args) => args[0] === 'shortlog' && args.includes('-sne')), 'shortlog is used');
  assert.equal(calls.some((args) => args[0] === 'log' && args.includes('--all')), false, 'no full log walk');
});

test('single line blame skips copy detection and caches the result', async () => {
  const cliPath = require.resolve('../src/git/cli');
  const original = require.cache[cliPath].exports;
  const calls = [];
  require.cache[cliPath].exports = {
    ...original,
    runGit: async (cwd, args) => { calls.push(args); return { code: 0, stdout: '', stderr: '' }; },
  };
  delete require.cache[require.resolve('../src/git/repo')];
  const { Repo } = require('../src/git/repo');
  require.cache[cliPath].exports = original;
  const repo = new Repo(process.cwd());
  repo.state.headOid = 'abc';
  await repo.getBlame('a.txt', '', { start: 3, end: 3 });
  const blameCall = calls.find((args) => args[0] === 'blame');
  assert.ok(blameCall, 'blame was invoked');
  assert.equal(blameCall.includes('-C'), false, 'copy detection is skipped for single lines');
  assert.ok(blameCall.includes('-L'));
  const before = calls.length;
  await repo.getBlame('a.txt', '', { start: 3, end: 3 });
  assert.equal(calls.length, before, 'the repeated single line query is cached');
});

test('getBranchesContaining caches the result per commit', async () => {
  const cliPath = require.resolve('../src/git/cli');
  const original = require.cache[cliPath].exports;
  const calls = [];
  require.cache[cliPath].exports = {
    ...original,
    runGit: async (cwd, args) => {
      calls.push(args);
      return { code: 0, stdout: 'main\nfeature\n', stderr: '' };
    },
  };
  delete require.cache[require.resolve('../src/git/repo')];
  const { Repo } = require('../src/git/repo');
  require.cache[cliPath].exports = original;
  const repo = new Repo(process.cwd());
  const first = await repo.getBranchesContaining('abc123');
  assert.deepEqual(first, ['main', 'feature']);
  const before = calls.length;
  await repo.getBranchesContaining('abc123');
  assert.equal(calls.length, before, 'the second lookup is cached');
  await repo.getBranchesContaining('def456');
  assert.equal(calls.length, before + 1, 'a different commit is fetched');
});

test('the workspace scan honours the configurable repository limit', async () => {
  const vscodeMock = {
    env: { language: 'en' },
    workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }) },
    window: {},
    commands: { executeCommand: async () => undefined },
  };
  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') return vscodeMock;
    return originalLoad.call(this, request, parent, isMain);
  };
  let GitContext;
  try {
    ({ GitContext } = require('../src/context'));
  } finally {
    Module._load = originalLoad;
  }
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-maxrepos-'));
  for (let i = 0; i < 4; i += 1) {
    const repo = path.join(workspace, `repo-${i}`);
    fs.mkdirSync(repo);
    git(repo, 'init');
  }
  const ctx = new GitContext({ workspaceState: { get: (_k, fallback) => fallback } });
  assert.equal(ctx.maxRepos, 64, 'the default limit is 64');
  await ctx.discoverRepos([{ uri: { fsPath: workspace } }]);
  assert.equal(ctx.repos.length, 4);
  ctx.dispose();
  fs.rmSync(workspace, { recursive: true, force: true });
});

test('the workspace scan skips common heavy build directories', async () => {
  const vscodeMock = {
    env: { language: 'en' },
    workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }) },
    window: {},
    commands: { executeCommand: async () => undefined },
  };
  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') return vscodeMock;
    return originalLoad.call(this, request, parent, isMain);
  };
  let GitContext;
  try {
    ({ GitContext } = require('../src/context'));
  } finally {
    Module._load = originalLoad;
  }
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-skipdirs-'));
  for (const name of ['.gradle', 'vendor', 'bin', 'obj', '.next', 'coverage', '.mvn', 'Pods']) {
    const repo = path.join(workspace, name, 'inner');
    fs.mkdirSync(repo, { recursive: true });
    git(repo, 'init');
  }
  const ctx = new GitContext({ workspaceState: { get: (_k, fallback) => fallback } });
  await ctx.discoverRepos([{ uri: { fsPath: workspace } }]);
  assert.equal(ctx.repos.length, 0, 'heavy directories are not scanned');
  ctx.dispose();
  fs.rmSync(workspace, { recursive: true, force: true });
});

test('refreshAll keeps the number of parallel repository refreshes bounded', async () => {
  const vscodeMock = {
    env: { language: 'en' },
    workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }) },
    window: {},
    commands: { executeCommand: async () => undefined },
  };
  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') return vscodeMock;
    return originalLoad.call(this, request, parent, isMain);
  };
  let GitContext;
  try {
    ({ GitContext } = require('../src/context'));
  } finally {
    Module._load = originalLoad;
  }
  const ctx = new GitContext({ workspaceState: { get: (_k, fallback) => fallback } });
  let running = 0;
  let peak = 0;
  ctx.repos = Array.from({ length: 10 }, () => ({
    refresh: async () => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
    },
    dispose() {},
  }));
  await ctx.refreshAll();
  assert.equal(peak, 4, 'at most four repositories refresh in parallel');
  ctx.dispose();
});

test('refreshAll clamps a manually edited concurrency setting to 32', async () => {
  const contextPath = require.resolve('../src/context');
  const utilPath = require.resolve('../src/util');
  const originalContext = require.cache[contextPath];
  const originalUtil = require.cache[utilPath];
  delete require.cache[contextPath];
  const util = require('../src/util');
  require.cache[utilPath].exports = {
    ...util,
    getConfig: (key, fallback) => key === 'refreshConcurrency' ? 1000 : fallback,
  };
  let GitContext;
  try {
    ({ GitContext } = require('../src/context'));
  } finally {
    if (originalContext) require.cache[contextPath] = originalContext;
    else delete require.cache[contextPath];
    if (originalUtil) require.cache[utilPath] = originalUtil;
    else delete require.cache[utilPath];
  }
  const ctx = new GitContext({ workspaceState: { get: (_key, fallback) => fallback } });
  let running = 0;
  let peak = 0;
  ctx.repos = Array.from({ length: 40 }, () => ({
    refresh: async () => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
    },
    dispose() {},
  }));
  await ctx.refreshAll();
  assert.equal(peak, 32);
  ctx.dispose();
});

test('an invisible log view does not pull git data', async () => {
  const vscodeMock = {
    env: { language: 'en' },
    workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }) },
    window: {},
    commands: { executeCommand: async () => undefined },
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
  const provider = new SidebarLogViewProvider(ctx, true);
  let pushes = 0;
  provider.session = { repos: [], push: () => { pushes += 1; } };
  provider.view = { visible: false, webview: {}, description: '' };
  provider.refresh();
  assert.equal(pushes, 0, 'an invisible view does not pull data');
  assert.equal(provider._dirty, true, 'the view is marked dirty');
  provider.view.visible = true;
  provider.refresh();
  assert.equal(pushes, 1, 'the visible view pulls the data');
  assert.equal(provider._dirty, false);
});

test('the reference fingerprint notices a new loose branch and a moved tag', async () => {
  const { Repo } = require('../src/git/repo');
  const root = setupRepo();
  try {
    const repo = new Repo(root);
    await repo.refresh();
    const before = repo.refsStamp();
    git(root, 'branch', 'feature-fingerprint');
    const afterBranch = repo.refsStamp();
    assert.notEqual(afterBranch, before, 'a new loose branch changes the fingerprint');
    git(root, 'tag', 'v0-fingerprint');
    const afterTag = repo.refsStamp();
    assert.notEqual(afterTag, afterBranch, 'a new tag changes the fingerprint');
    fs.writeFileSync(path.join(root, 'a.txt'), 'two\n');
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'second');
    git(root, 'update-ref', 'refs/heads/feature-fingerprint', 'HEAD');
    assert.notEqual(repo.refsStamp(), afterTag, 'moving a branch to another commit changes the fingerprint');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
