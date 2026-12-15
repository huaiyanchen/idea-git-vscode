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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-fix-'));
  git(root, 'init');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(root, 'a.txt'), 'one\ntwo\n');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'first');
  return root;
}

function buildVscodeMock(handlers = {}, config = {}) {
  return {
    env: { language: 'en' },
    workspace: {
      getConfiguration: () => ({
        get: (key, fallback) => (Object.prototype.hasOwnProperty.call(config, key) ? config[key] : fallback),
      }),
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

class FakeContext {
  constructor(repos) {
    this.repos = repos || [];
    this.activeRepo = this.repos[0] || null;
    this.listeners = new Map();
  }
  on(event, handler) { this.listeners.set(event, handler); }
  emit(event, payload) { this.listeners.get(event)?.(payload); }
  async discoverRepos() { return this.repos; }
  async refreshAll() {}
  async repoForFile(fsPath) { return this.repoResolver ? this.repoResolver(fsPath) : null; }
  async ensureRepoForFile(fsPath) { return this.repoResolver ? this.repoResolver(fsPath) : null; }
  setActiveRepo(repo) { this.activeRepo = repo; }
  getChangelists() { return { activeId: 'default', lists: [], assignments: {} }; }
  get _loadState() { return (_key, fallback) => fallback; }
}

/** Load src/extension.js with a fake GitContext so the wiring can be observed. */
async function activateExtension(vscodeMock, { repos = [], repoForFile, config = {}, onDecorationRebuild } = {}) {
  const contextPath = require.resolve('../src/context');
  const commandsPath = require.resolve('../src/commands');
  const viewPath = require.resolve('../src/views/logView');
  const extensionPath = require.resolve('../src/extension');
  const decorationPath = require.resolve('../src/ui/decorations');
  const statusPath = require.resolve('../src/ui/statusBar');
  const utilPath = require.resolve('../src/util');
  const originals = {
    context: require.cache[contextPath],
    commands: require.cache[commandsPath],
    view: require.cache[viewPath],
    extension: require.cache[extensionPath],
    decorations: require.cache[decorationPath],
    status: require.cache[statusPath],
    util: require.cache[utilPath],
  };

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
  require.cache[decorationPath] = {
    id: decorationPath, filename: decorationPath, loaded: true,
    exports: { IdeaFileDecorationProvider: class { constructor() { return { rebuild() { onDecorationRebuild?.(); } }; } } },
  };
  require.cache[statusPath] = {
    id: statusPath, filename: statusPath, loaded: true,
    exports: { IdeaStatusBar: class { constructor() { return { update() {} }; } } },
  };
  // The extension reads its settings while it activates, so the settings are
  // injected through the module it destructures them from.
  const originalUtil = require.cache[utilPath]?.exports || require('../src/util');
  require.cache[utilPath] = {
    id: utilPath, filename: utilPath, loaded: true,
    exports: {
      ...originalUtil,
      getConfig: (key, fallback) => (
        Object.prototype.hasOwnProperty.call(config, key) ? config[key] : fallback
      ),
    },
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
    restore: () => {
      const pairs = [
        [contextPath, originals.context],
        [commandsPath, originals.commands],
        [viewPath, originals.view],
        [extensionPath, originals.extension],
        [decorationPath, originals.decorations],
        [statusPath, originals.status],
        [utilPath, originals.util],
      ];
      for (const [modulePath, value] of pairs) {
        if (value) require.cache[modulePath] = value;
        else delete require.cache[modulePath];
      }
    },
  };
}

function fakeRepo(root, { fail = false } = {}) {
  const repo = {
    root,
    refreshes: 0,
    state: { operation: 'none', conflictedCount: 0, branch: 'main' },
    refsStamp: () => `stamp-${root}`,
    async refresh() {
      repo.refreshes += 1;
      if (fail) throw new Error('fatal: index file corrupt');
    },
  };
  return repo;
}

test('a broken repository does not stop the poll for the other repositories', async () => {
  const intervals = [];
  const originalSetInterval = global.setInterval;
  global.setInterval = (fn) => { intervals.push(fn); return { unref() {} }; };
  const broken = fakeRepo('/repo-broken', { fail: true });
  const good1 = fakeRepo('/repo-good1');
  const good2 = fakeRepo('/repo-good2');
  // A single worker makes the order observable: the repositories behind the
  // broken one are only polled when the failure is contained.
  const { restore } = await activateExtension(buildVscodeMock(), {
    repos: [broken, good1, good2],
    config: { refreshConcurrency: 1 },
  });
  try {
    assert.equal(intervals.length, 1, 'the poll timer is registered');
    await intervals[0]();
    assert.equal(good1.refreshes, 1, 'the repository after the broken one is still polled');
    assert.equal(good2.refreshes, 1, 'every other repository is still polled');
  } finally {
    global.setInterval = originalSetInterval;
    restore();
  }
});

test('a failing refresh after saving a file does not raise an unhandled rejection', async () => {
  let saveHandler = null;
  const vscodeMock = buildVscodeMock({
    onDidSaveTextDocument: (handler) => { saveHandler = handler; return { dispose() {} }; },
  });
  const broken = fakeRepo('/repo-broken', { fail: true });
  const rejections = [];
  const onRejection = (err) => rejections.push(err);
  process.on('unhandledRejection', onRejection);
  const { restore } = await activateExtension(vscodeMock, {
    repos: [broken],
    repoForFile: () => broken,
  });
  try {
    saveHandler({ uri: { fsPath: '/repo-broken/file.txt', scheme: 'file' } });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(rejections.map((err) => err.message), [], 'the failure is handled inside the extension');
  } finally {
    process.off('unhandledRejection', onRejection);
    restore();
  }
});

test('continuous repository changes neither starve nor multiply UI rebuilds', async () => {
  let rebuilds = 0;
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  const originalDateNow = Date.now;
  let now = 0;
  let nextTimerId = 1;
  let timers = [];
  global.setTimeout = (fn, delay) => {
    const id = nextTimerId;
    nextTimerId += 1;
    timers.push({ id, fn, at: now + delay });
    return id;
  };
  global.clearTimeout = (id) => { timers = timers.filter((timer) => timer.id !== id); };
  Date.now = () => now;
  const { result, restore } = await activateExtension(buildVscodeMock(), {
    onDecorationRebuild: () => { rebuilds += 1; },
  });
  try {
    for (now = 0; now <= 3200; now += 1) {
      if (now % 30 === 0) result.ctx.emit('repoChange', {});
      const due = timers.filter((timer) => timer.at <= now);
      timers = timers.filter((timer) => timer.at > now);
      for (const timer of due) timer.fn();
    }
    assert.ok(rebuilds >= 1, 'a continuous event stream does not starve the UI');
    assert.ok(rebuilds <= 4, `expected at most four rebuilds, got ${rebuilds}`);
  } finally {
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
    Date.now = originalDateNow;
    restore();
  }
});

test('the background poll clamps a manually edited concurrency setting to 32', async () => {
  const intervals = [];
  const originalSetInterval = global.setInterval;
  global.setInterval = (fn) => { intervals.push(fn); return { unref() {} }; };
  let running = 0;
  let peak = 0;
  const repos = Array.from({ length: 40 }, (_, index) => ({
    ...fakeRepo(`/repo-${index}`),
    refresh: async () => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 10));
      running -= 1;
    },
  }));
  const { restore } = await activateExtension(buildVscodeMock(), {
    repos,
    config: { refreshConcurrency: 1000 },
  });
  try {
    await intervals[0]();
    assert.equal(peak, 32);
  } finally {
    global.setInterval = originalSetInterval;
    restore();
  }
});

test('the inline blame cache follows the working copy of the file', async () => {
  const { Repo } = require('../src/git/repo');
  const root = setupRepo();
  try {
    const repo = new Repo(root);
    await repo.refresh();
    const committed = await repo.getBlame('a.txt', '', { start: 2, end: 2 });
    assert.equal(committed.length, 1);
    assert.notEqual(committed[0].sha, '0'.repeat(40), 'the committed line has a real author');

    fs.writeFileSync(path.join(root, 'a.txt'), 'one\nchanged\n');
    const afterEdit = await repo.getBlame('a.txt', '', { start: 2, end: 2 });
    assert.equal(
      afterEdit[0].sha,
      '0'.repeat(40),
      'the edited line is attributed to the working copy, not to the stale cache',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the inline blame cache detects same-size edits with a fixed mtime', async () => {
  const { Repo } = require('../src/git/repo');
  const root = setupRepo();
  try {
    const repo = new Repo(root);
    await repo.refresh();
    const file = path.join(root, 'a.txt');
    const fixedTime = new Date(Math.floor(Date.now() / 1000) * 1000);
    fs.writeFileSync(file, 'one\nsix\n');
    fs.utimesSync(file, fixedTime, fixedTime);
    await repo.getBlame('a.txt', '', { start: 2, end: 2 });

    fs.writeFileSync(file, 'one\ntwo\n');
    fs.utimesSync(file, fixedTime, fixedTime);
    const afterEdit = await repo.getBlame('a.txt', '', { start: 2, end: 2 });
    assert.notEqual(afterEdit[0].sha, '0'.repeat(40), 'the restored line uses its committed attribution');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the reference fingerprint covers every reference of a large repository', async () => {
  const { Repo } = require('../src/git/repo');
  const root = setupRepo();
  try {
    const sha = git(root, 'rev-parse', 'HEAD');
    const heads = path.join(root, '.git', 'refs', 'heads');
    fs.mkdirSync(heads, { recursive: true });
    for (let i = 0; i < 600; i += 1) {
      fs.writeFileSync(path.join(heads, `bulk-${String(i).padStart(4, '0')}`), `${sha}\n`);
    }
    const repo = new Repo(root);
    await repo.refresh();
    const before = repo.refsStamp();

    // Pick a reference that is beyond the first entries of the directory, so a
    // fingerprint that only looks at a prefix of the directory misses it.
    const entries = fs.readdirSync(heads);
    assert.ok(entries.length > 500, 'the repository has more than 500 references');
    const beyond = entries[550];
    const target = path.join(heads, beyond);
    fs.writeFileSync(target, `${sha}\n`);
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(target, future, future);

    assert.notEqual(repo.refsStamp(), before, 'a reference beyond the prefix still changes the fingerprint');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the author statistics walk is bounded', async () => {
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
  const shortlog = calls.find((args) => args[0] === 'shortlog');
  assert.ok(shortlog, 'shortlog is used');
  assert.ok(
    shortlog.some((arg) => String(arg).startsWith('--max-count=')),
    'the walk is bounded',
  );
});

test('the author statistics fall back to a bounded log walk on older git', async () => {
  const cliPath = require.resolve('../src/git/cli');
  const original = require.cache[cliPath].exports;
  const calls = [];
  require.cache[cliPath].exports = {
    ...original,
    runGit: async (cwd, args) => {
      calls.push(args);
      if (args[0] === 'shortlog') return { code: 1, stdout: '', stderr: 'unknown option --max-count' };
      if (args[0] === 'log') {
        return { code: 0, stdout: 'Ann\x1fa@b.c\nBob\x1fb@b.c\nAnn\x1fa@b.c\n', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  delete require.cache[require.resolve('../src/git/repo')];
  const { Repo } = require('../src/git/repo');
  require.cache[cliPath].exports = original;
  const repo = new Repo(process.cwd());
  const authors = await repo.getAuthors();
  assert.deepEqual(authors, [
    { name: 'Ann', email: 'a@b.c', count: 2 },
    { name: 'Bob', email: 'b@b.c', count: 1 },
  ], 'the fallback counts the authors of the bounded walk');
  const logCall = calls.find((args) => args[0] === 'log');
  assert.ok(logCall, 'the log walk is used');
  assert.ok(
    logCall.some((arg) => String(arg).startsWith('--max-count=')),
    'the fallback walk is bounded as well',
  );
});

test('a revision that looks like an option is never passed to git', async () => {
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

  await repo.getLog({ branch: '--output=/tmp/pwn', maxCount: 1, graph: false });
  const malicious = calls.filter((args) => args.some((arg) => String(arg).includes('pwn')));
  assert.deepEqual(malicious, [], 'the option like revision is dropped');

  calls.length = 0;
  await repo.getLog({ branch: 'main', range: '--all', maxCount: 1, graph: false });
  const rangeCall = calls.find((args) => args[0] === 'log');
  assert.ok(rangeCall, 'the log command was called');
  assert.equal(rangeCall.includes('--all'), false, 'the option like range is dropped');
  assert.equal(rangeCall.includes('main'), true, 'a real branch is still passed');
});

test('branch filters allow valid Unicode names but still reject option-like revisions', async () => {
  const cliPath = require.resolve('../src/git/cli');
  const original = require.cache[cliPath]?.exports || require('../src/git/cli');
  const calls = [];
  require.cache[cliPath].exports = {
    ...original,
    runGit: async (cwd, args) => { calls.push(args); return { code: 0, stdout: '', stderr: '' }; },
  };
  delete require.cache[require.resolve('../src/git/repo')];
  const { Repo } = require('../src/git/repo');
  require.cache[cliPath].exports = original;
  const repo = new Repo(process.cwd());

  for (const branch of ['功能/开发', 'release.v1', 'feat\u00a0x', '--output=/tmp/pwn']) {
    calls.length = 0;
    await repo.getLog({ branch, maxCount: 1, graph: false });
    const logCall = calls.find((args) => args[0] === 'log');
    assert.ok(logCall, 'the log command was called');
    assert.equal(logCall.includes(branch), !branch.startsWith('--'), branch);
  }
});
