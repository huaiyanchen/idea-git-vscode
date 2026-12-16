'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const Module = require('module');

const settings = {};
const logs = [];
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return { workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }) } };
  return originalLoad.call(this, request, parent, isMain);
};
const { GitContext } = require('../src/context');
const { setOutputChannel } = require('../src/git/cli');
const { buildCommitModel } = require('../src/views/commitPanel');
const { ROOT_COLORS } = require('../src/ui/repoPresentation');
const { updateRepoPresentation } = require('../src/ui/repoPresentation');
const pkg = require('../package.json');
Module._load = originalLoad;
setOutputChannel({ appendLine: (line) => logs.push(line) });

function repository(root) {
  fs.mkdirSync(root, { recursive: true });
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  return root;
}

function context() {
  return new GitContext({ workspaceState: { get: (_key, fallback) => fallback }, getConfig: (key, fallback) => Object.hasOwn(settings, key) ? settings[key] : fallback });
}

function roots(ctx) {
  return ctx.repos.map((repo) => path.resolve(repo.root)).sort();
}

function resetSettings(t) {
  for (const key of Object.keys(settings)) delete settings[key];
  t.after(() => { for (const key of Object.keys(settings)) delete settings[key]; });
}

test('v1.1.4 scan configuration allows six levels and nested repositories by default', () => {
  const properties = pkg.contributes.configuration.properties;
  assert.equal(properties['ideaGit.scanSubfolders'].default, 3);
  assert.equal(properties['ideaGit.scanSubfolders'].maximum, 6);
  assert.equal(properties['ideaGit.scanNestedRepos'].default, true);
});

test('v1.1.4 discovers repositories at levels one through four and nested inside a repository', async (t) => {
  resetSettings(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v114-tree-'));
  const expected = [
    repository(path.join(workspace, 'one')),
    repository(path.join(workspace, 'a', 'two')),
    repository(path.join(workspace, 'a', 'b', 'three')),
    repository(path.join(workspace, 'a', 'b', 'c', 'four')),
    repository(path.join(workspace, 'one', 'inside', 'nested')),
  ];
  const ctx = context();
  await ctx.discoverRepos([workspace]);
  assert.deepEqual(roots(ctx), expected.map((root) => path.resolve(root)).sort());
  ctx.dispose();
});

test('v1.1.4 distinguishes same-named repositories across workspace folders', async (t) => {
  resetSettings(t);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v114-multi-root-'));
  const first = repository(path.join(base, 'a', 'x', 'svc'));
  const second = repository(path.join(base, 'b', 'x', 'svc'));
  const ctx = context();
  await ctx.discoverRepos([path.join(base, 'a'), path.join(base, 'b')]);
  assert.notEqual(ctx.repos.find((repo) => repo.root === first).displayName, ctx.repos.find((repo) => repo.root === second).displayName);
  ctx.dispose();
});

test('v1.1.4 returns for more than sixteen same-named repositories without reusing colors', () => {
  const repos = Array.from({ length: 17 }, (_value, index) => ({ name: 'svc', root: `/workspace/${index}/svc` }));
  const timeout = setTimeout(() => { throw new Error('presentation allocation timed out'); }, 1000);
  try {
    updateRepoPresentation(repos, ['/workspace']);
    assert.equal(new Set(repos.map((repo) => repo.rootColor)).size, 17);
  } finally {
    clearTimeout(timeout);
  }
});

test('v1.1.4 scanSubfolders zero only discovers a repository at the workspace root', async (t) => {
  resetSettings(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v114-zero-'));
  repository(path.join(workspace, 'child'));
  settings.scanSubfolders = 0;
  const ctx = context();
  await ctx.discoverRepos([workspace]);
  assert.deepEqual(roots(ctx), [], 'depth zero does not look below the workspace root');
  delete settings.scanSubfolders;
  ctx.dispose();

  const deep = context();
  await deep.discoverRepos([workspace]);
  assert.deepEqual(roots(deep), [path.resolve(path.join(workspace, 'child'))], 'the default depth finds a repository one level below the workspace root');
  deep.dispose();
});

test('v1.1.4 scanNestedRepos false retains repositories but does not descend into them', async (t) => {
  resetSettings(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v114-no-nested-'));
  const outer = repository(path.join(workspace, 'outer'));
  repository(path.join(outer, 'inner'));
  settings.scanNestedRepos = false;
  const ctx = context();
  await ctx.discoverRepos([workspace]);
  assert.deepEqual(roots(ctx), [outer]);
  delete settings.scanNestedRepos;
  ctx.dispose();
});

test('v1.1.4 repository scanning has a directory budget and reports truncation', async (t) => {
  resetSettings(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v114-budget-'));
  for (let index = 0; index < 450; index += 1) {
    const branch = path.join(workspace, `branch-${index}`);
    for (let child = 0; child < 50; child += 1) fs.mkdirSync(path.join(branch, `child-${child}`), { recursive: true });
  }
  const now = Date.now;
  let clock = 0;
  Date.now = () => clock;
  logs.length = 0;
  const ctx = context();
  try {
    const started = performance.now();
    const scan = ctx.discoverRepos([workspace]);
    clock += 3001;
    await scan;
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 30000, `scan did not finish within its budget: ${elapsed}ms`);
    assert.ok(logs.some((line) => line.includes('Repository scan stopped') && line.includes('3000ms')), 'budget truncation must be logged');
  } finally {
    Date.now = now;
    ctx.dispose();
  }
});

test('v1.1.4 assigns files to the innermost repository and keeps outer files on the outer repository', async (t) => {
  resetSettings(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v114-owner-'));
  const outer = repository(path.join(workspace, 'outer'));
  const inner = repository(path.join(outer, 'modules', 'inner'));
  const ctx = context();
  ctx.repos = [{ root: outer, dispose() {} }, { root: inner, dispose() {} }];
  ctx.scanReposAround = async () => {};
  assert.equal(path.resolve((await ctx.ensureRepoForFile(path.join(inner, 'file.txt'))).root), path.resolve(inner));
  assert.equal(path.resolve((await ctx.ensureRepoForFile(path.join(outer, 'file.txt'))).root), path.resolve(outer));
  ctx.dispose();
});

test('v1.1.4 assigns globally unique stable colors beyond the root palette', () => {
  const repos = Array.from({ length: 20 }, (_value, index) => ({ name: `svc${index % 4}`, root: `/workspace/group-${index % 3}/${index}/svc${index % 4}` }));
  updateRepoPresentation(repos, ['/workspace']);
  assert.equal(new Set(repos.map((repo) => repo.rootColor)).size, repos.length);
  const colors = repos.map((repo) => repo.rootColor);
  updateRepoPresentation(repos, ['/workspace']);
  assert.deepEqual(repos.map((repo) => repo.rootColor), colors);
});

test('v1.1.4 adaptively registers deep repositories once and refreshes repository views', async (t) => {
  resetSettings(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v114-adaptive-'));
  const deep = repository(path.join(workspace, 'one', 'two', 'three', 'four', 'five'));
  const ctx = context();
  await ctx.discoverRepos([workspace]);
  assert.equal(ctx.repos.length, 0);
  let changes = 0;
  ctx.on('reposChanged', () => { changes += 1; });
  const repo = await ctx.ensureRepoForFile(path.join(deep, 'file.txt'));
  assert.equal(path.resolve(repo.root), path.resolve(deep));
  assert.equal(ctx.repos.length, 1);
  assert.ok(changes > 0);
  ctx.repos.push({ root: path.join(workspace, 'other'), name: 'other', state: { branch: 'main', refs: { local: [], remote: [], tags: [] } }, dispose() {} });
  const model = buildCommitModel(ctx.repos, ctx.getChangelists(), {});
  assert.equal(model.repoCount, 2);
  const originalScan = ctx.scanReposAround.bind(ctx);
  let scans = 0;
  ctx.scanReposAround = async (...args) => { scans += 1; return originalScan(...args); };
  const missingFile = path.join(workspace, 'one', 'two', 'three', 'four', 'another.txt');
  assert.equal(await ctx.ensureRepoForFile(missingFile), null);
  assert.equal(await ctx.ensureRepoForFile(missingFile), null);
  assert.ok(scans <= 2);
  ctx.dispose();
});

test('v1.1.4 disambiguates same-named repositories and assigns distinct stable root colors', async (t) => {
  resetSettings(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v114-same-'));
  repository(path.join(workspace, 'finedo', 'hxx-dev-run', 'sellstd_service'));
  repository(path.join(workspace, 'finedo', 'hxx-dev-push', 'sellstd_service'));
  repository(path.join(workspace, 'enginedaemon'));
  const ctx = context();
  await ctx.discoverRepos([workspace]);
  const same = ctx.repos.filter((repo) => repo.name === 'sellstd_service');
  assert.equal(same.length, 2);
  assert.notEqual(same[0].displayName, same[1].displayName);
  assert.ok(same.every((repo) => repo.displayName.endsWith('/sellstd_service')));
  assert.notEqual(same[0].rootColor, same[1].rootColor);
  assert.ok(ROOT_COLORS.includes(same[0].rootColor));
  const uniqueRepo = ctx.repos.find((repo) => repo.name === 'enginedaemon');
  assert.equal(uniqueRepo.displayName, 'enginedaemon');
  const secondScanColors = ctx.repos.map((repo) => repo.rootColor);
  await ctx.discoverRepos([workspace]);
  assert.deepEqual(ctx.repos.map((repo) => repo.rootColor), secondScanColors);
  ctx.dispose();
});

test('v1.1.4 adaptive scan honours the nested repository switch', async (t) => {
  resetSettings(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v114-adaptive-nested-'));
  const outer = repository(path.join(workspace, 'outer'));
  const inner = repository(path.join(outer, 'inner'));
  settings.scanSubfolders = 0;

  settings.scanNestedRepos = false;
  const closed = context();
  await closed.discoverRepos([workspace]);
  assert.deepEqual(roots(closed), [], 'the initial scan stays at the workspace root');
  await closed.scanReposAround(outer, undefined);
  assert.deepEqual(roots(closed), [path.resolve(outer)], 'the adaptive scan must not descend into a repository when nested scanning is off');
  closed.dispose();

  settings.scanNestedRepos = true;
  const open = context();
  await open.discoverRepos([workspace]);
  await open.scanReposAround(outer, undefined);
  assert.deepEqual(roots(open), [path.resolve(outer), path.resolve(inner)].sort(), 'the adaptive scan discovers the nested repository when nested scanning is on');
  open.dispose();
});
