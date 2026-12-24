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
Module._load = originalLoad;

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
  const runs = ['hxx-dev-run', 'hxx-dev-push', 'hxx-dev-switch'];
  return runs.map((run) => fakeRepo(path.join(workspace, 'finedo', run, 'sellstd_service')));
}

test('v1.1.10 same-named repositories get the shortest distinguishing suffix', () => {
  const workspace = path.join('/w', 'product');
  const repos = threeStacks(workspace);
  const unique = [fakeRepo(path.join(workspace, 'ordercenter')), fakeRepo(path.join(workspace, 'timertask'))];
  updateRepoPresentation([...repos, ...unique], [workspace]);
  assert.deepEqual(repos.map((repo) => repo.displayName), [
    'hxx-dev-run/sellstd_service',
    'hxx-dev-push/sellstd_service',
    'hxx-dev-switch/sellstd_service',
  ]);
  assert.deepEqual(unique.map((repo) => repo.displayName), ['ordercenter', 'timertask']);
});

test('v1.1.10 a first-segment clash only lengthens that repository', () => {
  const workspace = '/w/product';
  const repos = [
    fakeRepo(path.join(workspace, 'finedo', 'dev', 'a')),
    fakeRepo(path.join(workspace, 'finedo', 'test', 'a')),
    fakeRepo(path.join(workspace, 'finedo', 'dev', 'b')),
  ];
  updateRepoPresentation(repos, [workspace]);
  assert.deepEqual(repos.map((repo) => repo.displayName), ['dev/a', 'test/a', 'b']);
});

test('v1.1.10 clashing two-segment names grow to three segments without a top-level prefix otherwise', () => {
  const workspace = '/w/product';
  const repos = [
    fakeRepo(path.join(workspace, 'alpha', 'dev', 'svc')),
    fakeRepo(path.join(workspace, 'beta', 'dev', 'svc')),
  ];
  updateRepoPresentation(repos, [workspace]);
  assert.deepEqual(repos.map((repo) => repo.displayName).sort(), ['alpha/dev/svc', 'beta/dev/svc']);
});

test('v1.1.10 the third same-named repository keeps two segments and a later clash lengthens to three', () => {
  const workspace = '/w/product';
  const repos = [
    fakeRepo(path.join(workspace, 'finedo', 'dev', 'svc')),
    fakeRepo(path.join(workspace, 'finedo', 'test', 'svc')),
    fakeRepo(path.join(workspace, 'other', 'dev', 'svc')),
  ];
  updateRepoPresentation(repos, [workspace]);
  assert.deepEqual(repos.map((repo) => repo.displayName), ['finedo/dev/svc', 'test/svc', 'other/dev/svc']);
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
  const firstRoot = repository(path.join(workspace, 'finedo', 'hxx-dev-run', 'sellstd_service'));
  const secondRoot = repository(path.join(workspace, 'finedo', 'hxx-dev-push', 'sellstd_service'));
  repository(path.join(workspace, 'ordercenter'));
  const ctx = new GitContext({
    workspaceState: { get: (_key, fallback) => fallback },
    getConfig: (_key, fallback) => fallback,
    workspaceFolders: [workspace],
  });
  ctx._workspaceFolders = [workspace];
  ctx.registerRepo(firstRoot);
  assert.equal(ctx.repos[0].displayName, 'sellstd_service');
  const repo = ctx.registerRepo(secondRoot);
  assert.equal(path.resolve(repo.root), path.resolve(secondRoot));
  assert.equal(ctx.repos[0].displayName, 'hxx-dev-run/sellstd_service');
  assert.equal(repo.displayName, 'hxx-dev-push/sellstd_service');
  ctx.dispose();
});

test('v1.1.10 the Branches tree shows display names and a full-path tooltip with sync arrows', async () => {
  const workspace = '/w/product';
  const repos = threeStacks(workspace);
  updateRepoPresentation(repos, [workspace]);
  const behind = repos[0];
  behind.state.upstream = 'origin/feature/x';
  behind.state.ahead = 2;
  behind.state.behind = 5;
  const provider = new BranchesTreeProvider({ repos, isFavoriteBranch: () => false });
  const items = await provider.getChildren();
  assert.deepEqual(items.map((item) => item.label), [
    'hxx-dev-run/sellstd_service',
    'hxx-dev-push/sellstd_service',
    'hxx-dev-switch/sellstd_service',
  ]);
  assert.match(items[0].tooltip, /\/w\/product\/finedo\/hxx-dev-run\/sellstd_service/);
  assert.match(items[0].tooltip, /feature\/x/);
  assert.match(items[0].tooltip, /origin\/feature\/x/);
  assert.match(items[0].tooltip, /5/);
  assert.match(items[0].tooltip, /2/);
  assert.match(items[0].description, /feature\/x/);
  assert.match(items[0].description, /↓5/);
  assert.match(items[0].description, /↑2/);
  assert.ok(items[0].description.indexOf('↓5') < items[0].description.indexOf('↑2'));
  assert.doesNotMatch(items[1].description, /[↓↑]/);
  assert.doesNotMatch(items[1].description, / · ?$/);
  assert.equal(items[1].description, 'feature/x → origin/feature/x');
});

test('v1.1.10 the Branches tree description has no dangling separators without differences', async () => {
  const repo = fakeRepo('/w/product/ordercenter', { state: { branch: 'main', upstream: '', ahead: 0, behind: 0, refs: { local: [], remote: [], tags: [] } } });
  updateRepoPresentation([repo], ['/w/product']);
  const provider = new BranchesTreeProvider({ repos: [repo, fakeRepo('/w/product/timertask')], isFavoriteBranch: () => false });
  const items = await provider.getChildren();
  assert.equal(items[0].description, 'main');
  assert.match(items[0].tooltip, /\/w\/product\/ordercenter/);
});

test('v1.1.10 the Shelf tree shows display names and the repository path as tooltip', async () => {
  const workspace = '/w/product';
  const repos = threeStacks(workspace);
  updateRepoPresentation(repos, [workspace]);
  const provider = new ShelfTreeProvider({ repos });
  const items = await provider.getChildren();
  assert.deepEqual(items.map((item) => item.label), [
    'hxx-dev-run/sellstd_service (0)',
    'hxx-dev-push/sellstd_service (0)',
    'hxx-dev-switch/sellstd_service (0)',
  ]);
  assert.equal(items[1].tooltip, '/w/product/finedo/hxx-dev-push/sellstd_service');
});

test('v1.1.10 the status bar prefixes the display name and puts the path in the tooltip', () => {
  const workspace = '/w/product';
  const repos = threeStacks(workspace);
  updateRepoPresentation(repos, [workspace]);
  repos[1].state.branch = 'main';
  repos[1].state.ahead = 1;
  repos[1].state.behind = 3;
  const ctx = { repos, activeRepo: repos[1] };
  const bar = new IdeaStatusBar(ctx);
  const item = bar.branchItem;
  assert.equal(item.text, '$(git-branch) hxx-dev-push/sellstd_service: main ↓3 ↑1');
  assert.match(item.tooltip, /\/w\/product\/finedo\/hxx-dev-push\/sellstd_service/);
  ctx.repos = [repos[1]];
  bar.update();
  assert.equal(item.text, '$(git-branch) main ↓3 ↑1');
  bar.dispose();
});

test('v1.1.10 push payloads and the push dialog use display names with the real path as title', async () => {
  const workspace = '/w/product';
  const repos = threeStacks(workspace);
  updateRepoPresentation(repos, [workspace]);
  for (const repo of repos) repo.getOutgoingCommits = async () => [];
  const { payloads } = await collectPushPayloads(repos);
  assert.deepEqual(payloads.map((payload) => payload.name), [
    'hxx-dev-run/sellstd_service',
    'hxx-dev-push/sellstd_service',
    'hxx-dev-switch/sellstd_service',
  ]);
  assert.equal(payloads[0].root, '/w/product/finedo/hxx-dev-run/sellstd_service');
  const source = fs.readFileSync(require.resolve('../src/ui/pushDialog'), 'utf8');
  assert.match(source, /nameEl\.title = r\.root/);
});

test('v1.1.10 rebase dialog titles use display names', () => {
  const source = fs.readFileSync(require.resolve('../src/ui/rebaseDialog'), 'utf8');
  assert.match(source, /Interactive Rebase — \$\{repo\.displayName \|\| repo\.name\}/);
  assert.match(source, /renderRebaseHtml\(nonce, repo\.displayName \|\| repo\.name,/);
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
  assert.match(source, /Rollback \$\{repo\.displayName \|\| repo\.name\}/);
  assert.match(source, /已推送 \$\{repo\.displayName \|\| repo\.name\}/);
  assert.match(source, /Fetch 完成：\$\{repo\.displayName \|\| repo\.name\}/);
  assert.match(source, /Pull — \$\{repo\.displayName \|\| repo\.name\}/);
  assert.match(source, /Hard reset \$\{repo\.displayName \|\| repo\.name\}/);
  assert.match(source, /Manage Remotes — \$\{repo\.displayName \|\| repo\.name\}/);
  assert.match(source, /Git Worktrees — \$\{repo\.displayName \|\| repo\.name\}/);
  assert.match(source, /value: path\.join\(path\.dirname\(repo\.root\), `\$\{repo\.name\}-/);
  for (const match of source.matchAll(/ShowInformationMessage\(`([^`]*)`/g)) {
    if (/Incoming|Outgoing/.test(match[1])) assert.match(match[1], /repo\.displayName \|\| repo\.name/);
  }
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
