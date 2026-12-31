'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const Module = require('module');

const statusBarItems = [];
const vscodeMock = {
  env: { language: 'en' },
  workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }) },
  window: {
    createStatusBarItem: () => {
      const item = { text: '', tooltip: '', shown: false, show() { this.shown = true; }, hide() { this.shown = false; }, dispose() {} };
      statusBarItems.push(item);
      return item;
    },
  },
  StatusBarAlignment: { Left: 1 },
  TreeItem: class {
    constructor(label, collapsibleState) {
      this.label = label;
      this.collapsibleState = collapsibleState;
    }
  },
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  ThemeIcon: class { constructor(id) { this.id = id; } },
  ThemeColor: class { constructor(id) { this.id = id; } },
  EventEmitter: class { constructor() { this.event = () => {}; } fire() {} dispose() {} },
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return vscodeMock;
  return originalLoad.call(this, request, parent, isMain);
};
const { updateRepoPresentation } = require('../src/ui/repoPresentation');
const { BranchesTreeProvider } = require('../src/views/branches');
const { ShelfTreeProvider } = require('../src/views/shelf');
const { IdeaStatusBar } = require('../src/ui/statusBar');
const { collectPushPayloads } = require('../src/ui/pushDialog');
const { DICT, t } = require('../src/i18n');
Module._load = originalLoad;

// Fictional workspace layout: three same-named services under distinct
// environment folders, plus repositories whose names are unique already.
const WORKSPACE = '/w/product';
const STACKS = 'platform';
const SERVICE = 'billing-service';
const ENV_RUNS = ['env-alpha', 'env-beta', 'env-gamma'];

function serviceRoot(workspace, run) {
  return path.join(workspace, STACKS, run, SERVICE);
}

function repository(root) {
  fs.mkdirSync(root, { recursive: true });
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  return root;
}

function fakeRepo(root, overrides = {}) {
  return {
    name: path.basename(root),
    root,
    state: { branch: 'feature/x', upstream: 'origin/feature/x', ahead: 0, behind: 0, refs: { local: [], remote: [], tags: [] }, stashes: [] },
    getWorktrees: async () => [],
    ...overrides,
  };
}

function threeStacks(workspace) {
  return ENV_RUNS.map((run) => fakeRepo(serviceRoot(workspace, run)));
}

/** Runs `fn` with the VS Code language set to `language` (en / zh). */
function withLocale(language, fn) {
  const savedLanguage = vscodeMock.env.language;
  const savedLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') return vscodeMock;
    return savedLoad.call(this, request, parent, isMain);
  };
  vscodeMock.env.language = language;
  try {
    return fn();
  } finally {
    vscodeMock.env.language = savedLanguage;
    Module._load = savedLoad;
  }
}

/** Async variant of `withLocale` for tree providers. */
async function withLocaleAsync(language, fn) {
  const savedLanguage = vscodeMock.env.language;
  const savedLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') return vscodeMock;
    return savedLoad.call(this, request, parent, isMain);
  };
  vscodeMock.env.language = language;
  try {
    return await fn();
  } finally {
    vscodeMock.env.language = savedLanguage;
    Module._load = savedLoad;
  }
}

test('v1.1.10 same-named repositories get the shortest distinguishing suffix', () => {
  const workspace = path.join(WORKSPACE);
  const repos = threeStacks(workspace);
  const unique = [fakeRepo(path.join(workspace, 'gateway')), fakeRepo(path.join(workspace, 'scheduler'))];
  updateRepoPresentation([...repos, ...unique], [workspace]);
  assert.deepEqual(repos.map((repo) => repo.displayName), [
    'env-alpha/billing-service',
    'env-beta/billing-service',
    'env-gamma/billing-service',
  ]);
  assert.deepEqual(unique.map((repo) => repo.displayName), ['gateway', 'scheduler']);
});

test('v1.1.10 a first-segment clash only lengthens that repository', () => {
  const workspace = path.join(WORKSPACE);
  const repos = [
    fakeRepo(path.join(workspace, STACKS, 'dev', 'a')),
    fakeRepo(path.join(workspace, STACKS, 'test', 'a')),
    fakeRepo(path.join(workspace, STACKS, 'dev', 'b')),
  ];
  updateRepoPresentation(repos, [workspace]);
  assert.deepEqual(repos.map((repo) => repo.displayName), ['dev/a', 'test/a', 'b']);
});

test('v1.1.10 clashing two-segment names grow to three segments without a top-level prefix otherwise', () => {
  const workspace = path.join(WORKSPACE);
  const repos = [
    fakeRepo(path.join(workspace, 'alpha', 'dev', 'svc')),
    fakeRepo(path.join(workspace, 'beta', 'dev', 'svc')),
  ];
  updateRepoPresentation(repos, [workspace]);
  assert.deepEqual(repos.map((repo) => repo.displayName).sort(), ['alpha/dev/svc', 'beta/dev/svc']);
});

test('v1.1.10 the third same-named repository keeps two segments and a later clash lengthens to three', () => {
  const workspace = path.join(WORKSPACE);
  const repos = [
    fakeRepo(path.join(workspace, STACKS, 'dev', 'svc')),
    fakeRepo(path.join(workspace, STACKS, 'test', 'svc')),
    fakeRepo(path.join(workspace, 'other', 'dev', 'svc')),
  ];
  updateRepoPresentation(repos, [workspace]);
  assert.deepEqual(repos.map((repo) => repo.displayName), ['platform/dev/svc', 'test/svc', 'other/dev/svc']);
});

test('v1.1.10 a dynamically registered same-named repository refreshes the existing display names', async (t) => {
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') return vscodeMock;
    return originalLoad.call(this, request, parent, isMain);
  };
  const contextPath = require.resolve('../src/context');
  const cached = require.cache[contextPath];
  delete require.cache[contextPath];
  const { GitContext } = require('../src/context');
  Module._load = originalLoad;
  t.after(() => {
    if (cached) require.cache[contextPath] = cached;
    else delete require.cache[contextPath];
  });

  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v1110-dynamic-'));
  const firstRoot = repository(serviceRoot(workspace, 'env-alpha'));
  const secondRoot = repository(serviceRoot(workspace, 'env-beta'));
  repository(path.join(workspace, 'gateway'));
  const ctx = new GitContext({
    workspaceState: { get: (_key, fallback) => fallback },
    getConfig: (_key, fallback) => fallback,
    workspaceFolders: [workspace],
  });
  ctx._workspaceFolders = [workspace];
  ctx.registerRepo(firstRoot);
  assert.equal(ctx.repos[0].displayName, 'billing-service');
  const repo = ctx.registerRepo(secondRoot);
  assert.equal(path.resolve(repo.root), path.resolve(secondRoot));
  assert.equal(ctx.repos[0].displayName, 'env-alpha/billing-service');
  assert.equal(repo.displayName, 'env-beta/billing-service');
  ctx.dispose();
});

test('v1.1.10 the Branches tree shows display names and a full-path tooltip with sync arrows', async () => {
  const workspace = path.join(WORKSPACE);
  const repos = threeStacks(workspace);
  updateRepoPresentation(repos, [workspace]);
  const behind = repos[0];
  behind.state.upstream = 'origin/feature/x';
  behind.state.ahead = 2;
  behind.state.behind = 5;
  const provider = new BranchesTreeProvider({ repos, isFavoriteBranch: () => false });
  const items = await provider.getChildren();
  assert.deepEqual(items.map((item) => item.label), [
    'env-alpha/billing-service',
    'env-beta/billing-service',
    'env-gamma/billing-service',
  ]);
  // The tooltip carries the real repository root, whatever the separator of
  // the host running the tests is.
  assert.ok(items[0].tooltip.includes(repos[0].root), `tooltip carries the repository root: ${items[0].tooltip}`);
  assert.ok(items[0].tooltip.startsWith(repos[0].root), 'the root path comes first');
  assert.match(items[0].tooltip, /feature\/x/);
  assert.match(items[0].tooltip, /origin\/feature\/x/);
  assert.match(items[0].tooltip, /5/);
  assert.match(items[0].tooltip, /2/);
  // English VS Code renders the English labels (vscodeMock.env.language = en).
  assert.match(items[0].tooltip, /Current branch: feature\/x/);
  assert.match(items[0].tooltip, new RegExp(`Behind 5 / ahead 2`));
  assert.match(items[0].description, /feature\/x/);
  assert.match(items[0].description, /↓5/);
  assert.match(items[0].description, /↑2/);
  assert.ok(items[0].description.indexOf('↓5') < items[0].description.indexOf('↑2'));
  assert.doesNotMatch(items[1].description, /[↓↑]/);
  assert.doesNotMatch(items[1].description, / · ?$/);
  assert.equal(items[1].description, 'feature/x → origin/feature/x');

  // A branch row reads the same dictionary: English here, Chinese on a zh host.
  const single = fakeRepo(path.join(workspace, 'gateway'));
  single.state.refs.local = [{ name: 'main', behind: 4, ahead: 3, gone: false, isCurrent: true, upstream: 'origin/main', subject: 'Work' }];
  const singleProvider = new BranchesTreeProvider({ repos: [single], isFavoriteBranch: () => false });
  const groups = await singleProvider.getChildren();
  const localGroup = groups.find((group) => group.kind === 'local');
  const [branch] = await singleProvider.getChildren(localGroup);
  assert.match(branch.description, /↓4 can update/);
  assert.match(branch.description, /↑3 to push/);
  const [zhBranch] = await withLocaleAsync('zh', async () => {
    const zhGroups = await singleProvider.getChildren();
    const zhLocal = zhGroups.find((group) => group.kind === 'local');
    return singleProvider.getChildren(zhLocal);
  });
  assert.match(zhBranch.description, /↓4 可更新/);
  assert.match(zhBranch.description, /↑3 待推送/);
});

test('v1.1.10 the Branches tree description has no dangling separators without differences', async () => {
  const workspace = path.join(WORKSPACE);
  const gateway = path.join(workspace, 'gateway');
  const repo = fakeRepo(gateway, { state: { branch: 'main', upstream: '', ahead: 0, behind: 0, refs: { local: [], remote: [], tags: [] } } });
  updateRepoPresentation([repo], [workspace]);
  const provider = new BranchesTreeProvider({ repos: [repo, fakeRepo(path.join(workspace, 'scheduler'))], isFavoriteBranch: () => false });
  const items = await provider.getChildren();
  assert.equal(items[0].description, 'main');
  assert.ok(items[0].tooltip.includes(repo.root), 'the tooltip carries the repository root');
});

test('v1.1.10 the Shelf tree shows display names and the repository path as tooltip', async () => {
  const workspace = path.join(WORKSPACE);
  const repos = threeStacks(workspace);
  updateRepoPresentation(repos, [workspace]);
  const provider = new ShelfTreeProvider({ repos });
  const items = await provider.getChildren();
  assert.deepEqual(items.map((item) => item.label), [
    'env-alpha/billing-service (0)',
    'env-beta/billing-service (0)',
    'env-gamma/billing-service (0)',
  ]);
  assert.equal(items[1].tooltip, repos[1].root);
});

test('v1.1.10 the status bar prefixes the display name and puts the path in the tooltip', () => {
  const workspace = path.join(WORKSPACE);
  const repos = threeStacks(workspace);
  updateRepoPresentation(repos, [workspace]);
  repos[1].state.branch = 'main';
  repos[1].state.ahead = 1;
  repos[1].state.behind = 3;
  const ctx = { repos, activeRepo: repos[1] };
  const bar = new IdeaStatusBar(ctx);
  const item = bar.branchItem;
  assert.equal(item.text, '$(git-branch) env-beta/billing-service: main ↓3 ↑1');
  assert.ok(item.tooltip.includes(repos[1].root), `tooltip carries the repository root: ${item.tooltip}`);
  assert.match(item.tooltip, /IDEA Git branch: main/);
  withLocale('zh', () => bar.update());
  assert.match(item.tooltip, /IDEA Git 分支：main/);
  withLocale('en', () => bar.update());
  assert.match(item.tooltip, /IDEA Git branch: main/);
  ctx.repos = [repos[1]];
  bar.update();
  assert.equal(item.text, '$(git-branch) main ↓3 ↑1');
  bar.dispose();
});

test('v1.1.10 push payloads and the push dialog use display names with the real path as title', async () => {
  const workspace = path.join(WORKSPACE);
  const repos = threeStacks(workspace);
  updateRepoPresentation(repos, [workspace]);
  for (const repo of repos) repo.getOutgoingCommits = async () => [];
  const { payloads } = await collectPushPayloads(repos);
  assert.deepEqual(payloads.map((payload) => payload.name), [
    'env-alpha/billing-service',
    'env-beta/billing-service',
    'env-gamma/billing-service',
  ]);
  assert.equal(payloads[0].root, repos[0].root);
  const source = fs.readFileSync(require.resolve('../src/ui/pushDialog'), 'utf8');
  assert.match(source, /nameEl\.title = r\.root/);
  // The webview text comes from the dictionaries, not from literals.
  assert.match(source, /messages\.pushTagsNoneOption/);
  assert.match(source, /DATA\.i18n\.upToDate/);
});

test('v1.1.10 rebase dialog titles use display names', () => {
  const source = fs.readFileSync(require.resolve('../src/ui/rebaseDialog'), 'utf8');
  assert.match(source, /Interactive Rebase — \$\{repo\.displayName \|\| repo\.name\}/);
  assert.match(source, /renderRebaseHtml\(nonce, repo\.displayName \|\| repo\.name,/);
  assert.match(source, /messages\.rebaseOrderHint/);
  assert.match(source, /messages\.rebaseMessagePlaceholder/);
});

test('v1.1.10 repository pickers and dialogs use display names while worktree folders keep the repo name', () => {
  const source = fs.readFileSync(require.resolve('../src/commands'), 'utf8');
  const lines = source.split('\n');
  const picker = lines.find((line) => line.includes('ctx.repos.map((r) => ({ label:'));
  const index = lines.indexOf(picker);
  const pickerBlock = lines.slice(index - 1, index + 2).join('\n');
  assert.match(pickerBlock, /label: r\.displayName \|\| r\.name/);
  assert.match(pickerBlock, /detail: r\.root/);
  assert.match(source, /Git Branches — \$\{repo\.displayName \|\| repo\.name\}/);
  // The localized host messages name the display name, not the folder name.
  for (const key of ['pushedRepo', 'fetchDone', 'rollbackAllConfirm']) {
    const line = lines.find((candidate) => candidate.includes(`t('${key}'`) && candidate.includes('displayName'));
    assert.ok(line, `${key} is used with the display name`);
  }
  assert.match(source, /Pull — \$\{repo\.displayName \|\| repo\.name\}/);
  assert.match(source, /Hard reset \$\{repo\.displayName \|\| repo\.name\}/);
  assert.match(source, /Manage Remotes — \$\{repo\.displayName \|\| repo\.name\}/);
  assert.match(source, /Git Worktrees — \$\{repo\.displayName \|\| repo\.name\}/);
  assert.match(source, /value: path\.join\(path\.dirname\(repo\.root\), `\$\{repo\.name\}-/);
  for (const match of source.matchAll(/ShowInformationMessage\(`([^`]*)`/g)) {
    if (/Incoming|Outgoing/.test(match[1])) assert.match(match[1], /repo\.displayName \|\| repo\.name/);
  }
  // The old hardcoded Chinese notices are gone and resolve to both locales.
  for (const key of ['pushedRepo', 'fetchDone']) {
    assert.doesNotMatch(DICT.en[key], /[\u4e00-\u9fff]/, `en.${key} stays English`);
    assert.match(DICT.zh[key], /[\u4e00-\u9fff]/, `zh.${key} stays Chinese`);
  }
  assert.equal(t('pushedRepo', { repo: 'env-alpha/billing-service', branch: 'main' }, 'en'), 'Pushed env-alpha/billing-service (main).');
  assert.equal(t('pushedRepo', { repo: 'env-alpha/billing-service', branch: 'main' }, 'zh'), '已推送 env-alpha/billing-service (main)。');
  assert.equal(t('fetchDone', { repo: 'gateway' }, 'en'), 'Fetch finished: gateway');
});

test('v1.1.10 package version and documentation sections are bumped to 1.1.11', () => {
  const pkg = require('../package.json');
  assert.equal(pkg.version, '1.1.11');
  const changelog = fs.readFileSync(path.join(__dirname, '..', 'CHANGELOG.md'), 'utf8');
  const sections = [...changelog.matchAll(/^## (\d+\.\d+\.\d+)/gm)].map((match) => match[1]);
  assert.equal(sections[0], pkg.version);
  assert.ok(sections.includes('1.1.9'));
  const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  const readmeVersions = [...readme.matchAll(/^#{1,2} .*v(\d+\.\d+\.\d+)/gm)].map((match) => match[1]);
  assert.deepEqual([...new Set(readmeVersions)], [pkg.version]);
  const status = fs.readFileSync(path.join(__dirname, '..', 'STATUS.md'), 'utf8');
  assert.match(status, /1\.1\.10/);
});
