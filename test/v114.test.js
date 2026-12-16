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
const { setNormalizedPathCacheOptions } = require('../src/util');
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

test('v1.1.4 repository scanning stops at the time budget and reports truncation', async (t) => {
  resetSettings(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v114-budget-'));
  t.after(() => { fs.rmSync(workspace, { recursive: true, force: true }); });
  // The clock ticks once per call, so the scan walks a good part of the tree
  // before it reaches the deadline. Visiting more than one directory matters:
  // "the truncation is reported once" is only a real guard when the scan
  // could have reported it more than once.
  for (let index = 0; index < 40; index += 1) {
    const branch = path.join(workspace, `branch-${index}`);
    for (let child = 0; child < 100; child += 1) fs.mkdirSync(path.join(branch, `child-${child}`), { recursive: true });
  }
  const now = Date.now;
  let clock = 0;
  Date.now = () => clock++;
  logs.length = 0;
  const ctx = context();
  try {
    const started = performance.now();
    const scan = ctx.discoverRepos([workspace]);
    await scan;
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 30000, `scan did not finish within its budget: ${elapsed}ms`);
    const truncation = logs.find((line) => line.includes('Repository scan stopped'));
    assert.ok(truncation, 'budget truncation must be logged');
    assert.ok(truncation.includes('3000ms'), 'the truncation names the time budget');
    const visited = Number((truncation.match(/after visiting (\d+) directories/) || [])[1]);
    assert.ok(visited > 1, `the scan has to visit more than one directory, otherwise "reported once" proves nothing (visited ${visited})`);
    assert.equal(logs.filter((line) => line.includes('Repository scan stopped')).length, 1, 'the truncation is reported once');
  } finally {
    Date.now = now;
    ctx.dispose();
  }
});

test('v1.1.4 adaptive scan has a budget and reports truncation', async (t) => {
  resetSettings(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v114-adaptive-budget-'));
  t.after(() => { fs.rmSync(workspace, { recursive: true, force: true }); });
  for (let index = 0; index < 90; index += 1) {
    const branch = path.join(workspace, `branch-${index}`);
    for (let child = 0; child < 50; child += 1) fs.mkdirSync(path.join(branch, `child-${child}`), { recursive: true });
  }
  logs.length = 0;
  const ctx = context();
  try {
    const started = performance.now();
    await ctx.scanReposAround(workspace, null);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 30000, `the adaptive scan did not finish within its budget: ${elapsed}ms`);
    const truncation = logs.find((line) => line.includes('Adaptive repository scan stopped'));
    assert.ok(truncation, 'the adaptive scan must report that it stopped');
    assert.match(truncation, /after visiting 4001 directories/, 'the scan stops on the directory budget');
    assert.equal(logs.filter((line) => line.includes('Adaptive repository scan stopped')).length, 1, 'the truncation is reported once');
  } finally {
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
  repository(path.join(workspace, 'group', 'branch-a', 'shared_service'));
  repository(path.join(workspace, 'group', 'branch-b', 'shared_service'));
  repository(path.join(workspace, 'standalone_tool'));
  const ctx = context();
  await ctx.discoverRepos([workspace]);
  const same = ctx.repos.filter((repo) => repo.name === 'shared_service');
  assert.equal(same.length, 2);
  assert.notEqual(same[0].displayName, same[1].displayName);
  assert.ok(same.every((repo) => repo.displayName.endsWith('/shared_service')));
  assert.notEqual(same[0].rootColor, same[1].rootColor);
  assert.ok(ROOT_COLORS.includes(same[0].rootColor));
  const uniqueRepo = ctx.repos.find((repo) => repo.name === 'standalone_tool');
  assert.equal(uniqueRepo.displayName, 'standalone_tool');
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

test('v1.1.4 does not list the same repository twice on a case insensitive file system', async (t) => {
  resetSettings(t);
  const util = require('../src/util');
  const contextPath = require.resolve('../src/context');
  const originalNormalize = util.normalizePathForComparison;
  const savedContext = require.cache[contextPath];
  util.normalizePathForComparison = (input) => {
    const value = originalNormalize(input);
    return value ? value.replace(/\//g, '\\').toLowerCase() : value;
  };
  delete require.cache[contextPath];
  const { GitContext: WinContext } = require('../src/context');
  t.after(() => {
    util.normalizePathForComparison = originalNormalize;
    if (savedContext) require.cache[contextPath] = savedContext;
    else delete require.cache[contextPath];
  });

  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v114-win32-'));
  const repoRoot = repository(path.join(workspace, 'group', 'repo'));
  const ctx = new WinContext({ workspaceState: { get: (_key, fallback) => fallback }, getConfig: (key, fallback) => Object.hasOwn(settings, key) ? settings[key] : fallback });
  await ctx.discoverRepos([workspace]);
  assert.equal(ctx.repos.length, 1);
  ctx.registerRepo(repoRoot);
  await ctx.discoverRepos([workspace]);
  assert.equal(ctx.repos.length, 1, 'a dynamically registered repository must not be listed twice');
  assert.equal(new Set(roots(ctx)).size, ctx.repos.length);
  ctx.dispose();
});

test('v1.1.4 opening a file does not wait for the on-demand scan', { timeout: 10000 }, async (t) => {
  resetSettings(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v114-openfile-'));
  const deep = repository(path.join(workspace, 'one', 'two', 'three', 'four', 'five'));
  const ctx = context();
  await ctx.discoverRepos([workspace]);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const originalScan = ctx.scanReposAround.bind(ctx);
  ctx.scanReposAround = async (...args) => { await gate; return originalScan(...args); };
  const repo = await ctx.ensureRepoForFile(path.join(deep, 'file.txt'));
  assert.equal(path.resolve(repo.root), path.resolve(deep));
  release();
  await ctx.waitForAdaptiveScans();
  ctx.dispose();
});

test('v1.1.4 does not resolve every scanned directory on the file system', async (t) => {
  resetSettings(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v114-realpath-'));
  for (let index = 0; index < 40; index += 1) {
    fs.mkdirSync(path.join(workspace, `plain-${index}`, 'nested'), { recursive: true });
  }
  repository(path.join(workspace, 'plain-0', 'repo'));
  const originalRealpath = fs.realpathSync;
  const originalNative = fs.realpathSync.native;
  let calls = 0;
  const counted = (...args) => { calls += 1; return originalRealpath(...args); };
  fs.realpathSync = counted;
  fs.realpathSync.native = counted;
  t.after(() => { fs.realpathSync = originalRealpath; fs.realpathSync.native = originalNative; });
  const ctx = context();
  await ctx.discoverRepos([workspace]);
  assert.ok(calls < 20, `the scan resolved ${calls} paths, it must not resolve every directory`);
  ctx.dispose();
});

test('v1.1.4 root colors follow the repository path and not its name', () => {
  const alpha = { name: 'alpha', root: '/w/group/service' };
  const beta = { name: 'beta', root: '/w/group/service' };
  updateRepoPresentation([alpha], ['/w']);
  updateRepoPresentation([beta], ['/w']);
  assert.equal(alpha.rootColor, beta.rootColor, 'the same root path always gets the same color');
});

test('v1.1.4 dynamically registered repositories get a display name and a root color', async (t) => {
  resetSettings(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v114-dynamic-'));
  const repoRoot = repository(path.join(workspace, 'group', 'service'));
  const ctx = context();
  const repo = ctx.registerRepo(repoRoot);
  assert.equal(repo.displayName, 'service');
  assert.ok(repo.rootColor, 'a dynamically registered repository gets a root color');
  ctx.dispose();
});

test('v1.1.4 root colors do not reuse the graph lane colors', () => {
  const source = fs.readFileSync(require.resolve('../src/ui/logPanel'), 'utf8');
  const match = source.match(/const LANE_COLORS = \[([^\]]+)\]/);
  assert.ok(match, 'the graph lane palette is defined');
  const laneColors = match[1].split(',').map((value) => value.trim().replace(/^['"]|['"]$/g, ''));
  const overlap = ROOT_COLORS.filter((color) => laneColors.includes(color));
  assert.deepEqual(overlap, [], 'the root palette must not reuse the graph lane colors');
});

test('v1.1.5 a file in a repository nested below the scan depth stays with the inner repository', async (t) => {
  resetSettings(t);
  settings.scanSubfolders = 1;
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v115-nested-owner-'));
  const outer = repository(path.join(workspace, 'outer'));
  const inner = repository(path.join(outer, 'modules', 'inner'));
  const ctx = context();
  await ctx.discoverRepos([workspace]);
  assert.deepEqual(roots(ctx), [path.resolve(outer)], 'the inner repository is deeper than the scan reaches');
  const repo = await ctx.ensureRepoForFile(path.join(inner, 'file.txt'));
  assert.equal(path.resolve(repo.root), path.resolve(inner), 'the innermost repository owns the file');
  assert.ok(roots(ctx).includes(path.resolve(inner)), 'the inner repository joins the repository list');
  ctx.dispose();
});

test('v1.1.5 the nested repository probe does not steal files from the outer repository', async (t) => {
  resetSettings(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v115-nested-outer-'));
  const outer = repository(path.join(workspace, 'outer'));
  const inner = repository(path.join(outer, 'modules', 'inner'));
  const ctx = context();
  ctx.repos = [{ root: outer, dispose() {} }, { root: inner, dispose() {} }];
  ctx.scanReposAround = async () => {};
  assert.equal(path.resolve((await ctx.ensureRepoForFile(path.join(outer, 'file.txt'))).root), path.resolve(outer));
  assert.equal(path.resolve((await ctx.ensureRepoForFile(path.join(inner, 'file.txt'))).root), path.resolve(inner));
  ctx.dispose();
});

test('v1.1.5 a newly discovered repository brings its siblings into the list', async (t) => {
  resetSettings(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v115-sibling-'));
  const sibling = repository(path.join(workspace, 'a', 'b', 'c', 'd', 'sibling'));
  const target = repository(path.join(workspace, 'a', 'b', 'c', 'd', 'target'));
  const ctx = context();
  await ctx.discoverRepos([workspace]);
  assert.deepEqual(roots(ctx), [], 'the scan depth does not reach the repositories');
  const repo = await ctx.ensureRepoForFile(path.join(target, 'file.txt'));
  assert.equal(path.resolve(repo.root), path.resolve(target));
  await ctx.waitForAdaptiveScans();
  await new Promise((resolve) => setTimeout(resolve, 50));
  await ctx.waitForAdaptiveScans();
  assert.ok(roots(ctx).includes(path.resolve(sibling)), 'the sibling repository is discovered as well');
  ctx.dispose();
});

test('v1.1.5 the on-demand scan only runs for files outside the known repositories', async (t) => {
  resetSettings(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v115-trigger-'));
  const known = repository(path.join(workspace, 'known'));
  const ctx = context();
  await ctx.discoverRepos([workspace]);
  assert.deepEqual(roots(ctx), [path.resolve(known)]);
  let scans = 0;
  const originalScan = ctx.scanReposAround.bind(ctx);
  ctx.scanReposAround = async (...args) => { scans += 1; return originalScan(...args); };
  await ctx.ensureRepoForFile(path.join(known, 'file.txt'));
  await ctx.waitForAdaptiveScans();
  await new Promise((resolve) => setTimeout(resolve, 50));
  await ctx.waitForAdaptiveScans();
  assert.equal(scans, 0, 'a file inside a known repository does not trigger the on-demand scan');
  ctx.dispose();
});

test('v1.1.5 the on-demand scan stays inside the workspace folder', async (t) => {
  resetSettings(t);
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v115-parent-'));
  const workspace = path.join(parent, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const outside = repository(path.join(parent, 'outside'));
  const neighbour = repository(path.join(parent, 'neighbour'));
  const ctx = context();
  await ctx.discoverRepos([workspace]);
  await ctx.ensureRepoForFile(path.join(outside, 'file.txt'));
  await ctx.waitForAdaptiveScans();
  await new Promise((resolve) => setTimeout(resolve, 50));
  await ctx.waitForAdaptiveScans();
  assert.ok(!roots(ctx).includes(path.resolve(neighbour)), 'the scan does not climb above the workspace folder');
  ctx.dispose();
});

test('v1.1.5 the on-demand scan yields to the event loop between chunks', async (t) => {
  resetSettings(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v115-chunk-'));
  for (let index = 0; index < 60; index += 1) {
    fs.mkdirSync(path.join(workspace, `plain-${index}`, 'nested'), { recursive: true });
  }
  const ctx = context();
  await ctx.discoverRepos([workspace]);
  // A macro task chain only advances when the scan really hands the event loop
  // back; a micro task yield would keep the chain frozen for the whole scan.
  let ticks = 0;
  let running = true;
  const tick = () => {
    if (!running) return;
    ticks += 1;
    setImmediate(tick);
  };
  setImmediate(tick);
  await ctx.scanReposAround(workspace, null);
  running = false;
  assert.ok(ticks > 5, `the scan did not yield to the event loop between chunks (ticks=${ticks})`);
  ctx.dispose();
});

test('v1.1.5 the nested repository probe does not register a known repository again', async (t) => {
  resetSettings(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v115-probe-known-'));
  const outer = repository(path.join(workspace, 'outer'));
  const ctx = context();
  await ctx.discoverRepos([workspace]);
  assert.deepEqual(roots(ctx), [path.resolve(outer)]);
  const probe = ctx._findNestedRepoRoot(path.join(outer, 'src'), outer);
  assert.equal(probe, null, 'a known repository is never probed as a new nested repository');
  ctx.dispose();
});

test('v1.1.5 the nested repository probe does not leave the known repository', async (t) => {
  resetSettings(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v115-probe-boundary-'));
  const outer = repository(path.join(workspace, 'outer'));
  const sibling = repository(path.join(workspace, 'sibling'));
  const ctx = context();
  await ctx.discoverRepos([workspace]);
  const probe = ctx._findNestedRepoRoot(path.join(sibling, 'src'), outer);
  assert.equal(probe, null, 'the probe never walks past the known repository');
  ctx.dispose();
});

test('v1.1.5 the nested repository probe stops at a known repository', async (t) => {
  resetSettings(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v115-probe-stop-'));
  const outer = repository(path.join(workspace, 'outer'));
  const sibling = repository(path.join(workspace, 'sibling'));
  const ctx = context();
  await ctx.discoverRepos([workspace]);
  assert.ok(roots(ctx).includes(path.resolve(sibling)), 'the sibling repository is known');
  const probe = ctx._findNestedRepoRoot(path.join(sibling, 'src'), outer);
  assert.equal(probe, null, 'the probe stops at the known sibling instead of reporting it');
  ctx.dispose();
});

test('v1.1.5 the nested repository probe never reports a repository outside the known one', async (t) => {
  resetSettings(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v115-probe-outside-'));
  const outer = repository(path.join(workspace, 'outer'));
  const sibling = repository(path.join(workspace, 'sibling'));
  const ctx = context();
  ctx.repos = [{ root: outer, dispose() {} }];
  const probe = ctx._findNestedRepoRoot(path.join(sibling, 'src'), outer);
  assert.equal(probe, null, 'a repository next to the known one is not reported as nested');
  ctx.dispose();
});

test('v1.1.5 the nested repository probe caches its result per folder', async (t) => {
  resetSettings(t);
  settings.scanSubfolders = 1;
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v115-probe-cache-'));
  const outer = repository(path.join(workspace, 'outer'));
  const inner = repository(path.join(outer, 'modules', 'inner'));
  const ctx = context();
  await ctx.discoverRepos([workspace]);
  assert.deepEqual(roots(ctx), [path.resolve(outer)], 'the inner repository is not discovered by the scan');
  const directory = path.join(inner, 'src');
  const first = ctx._findNestedRepoRoot(directory, outer);
  const second = ctx._findNestedRepoRoot(directory, outer);
  assert.equal(path.resolve(first), path.resolve(inner), 'the inner repository is found');
  assert.equal(path.resolve(second), path.resolve(inner), 'the cached answer is the same');
  const cached = ctx._nestedProbeCache.get(ctx.normalizeRoot(directory));
  assert.ok(cached, 'the probe result is cached for the folder');
  assert.equal(path.resolve(cached.result), path.resolve(inner), 'the cached result is the inner repository');
  ctx.dispose();
});

test('v1.1.5 the scan depth is capped at the documented maximum', async (t) => {
  resetSettings(t);
  settings.scanSubfolders = 6;
  const ctx = context();
  assert.equal(ctx.scanDepth, 7, 'the deepest setting reaches one level below the configured maximum');
  settings.scanSubfolders = 99;
  assert.equal(ctx.scanDepth, 7, 'a value beyond the maximum is capped');
  settings.scanSubfolders = 0;
  assert.equal(ctx.scanDepth, 0, 'zero disables the scan below the workspace root');
  ctx.dispose();
});

test('v1.1.5 a repository at the deepest level is discovered', async (t) => {
  resetSettings(t);
  settings.scanSubfolders = 6;
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v115-deepest-'));
  const deepest = repository(path.join(workspace, 'a', 'b', 'c', 'd', 'e', 'f', 'deepest'));
  const ctx = context();
  await ctx.discoverRepos([workspace]);
  assert.ok(roots(ctx).includes(path.resolve(deepest)), 'the deepest repository is discovered');
  ctx.dispose();
});

test('v1.1.5 a dynamically registered repository survives the next scan', async (t) => {
  resetSettings(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v115-dynamic-keep-'));
  const outside = repository(path.join(workspace, 'outside'));
  const ctx = context();
  await ctx.discoverRepos([workspace]);
  ctx.registerRepo(outside);
  assert.ok(roots(ctx).includes(path.resolve(outside)), 'the dynamically registered repository is listed');
  await ctx.discoverRepos([workspace]);
  assert.ok(roots(ctx).includes(path.resolve(outside)), 'the dynamically registered repository is not dropped by the next scan');
  ctx.dispose();
});

test('v1.1.5 the on-demand scan does not resolve every directory on the file system', async (t) => {
  resetSettings(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v115-adaptive-realpath-'));
  for (let index = 0; index < 40; index += 1) {
    fs.mkdirSync(path.join(workspace, `plain-${index}`, 'nested'), { recursive: true });
  }
  repository(path.join(workspace, 'plain-0', 'repo'));
  // Count only the directories that are resolved during the scan itself: the
  // path helpers resolve a path on their own, that is not what this guards.
  const originalRealpath = fs.realpathSync;
  const originalNative = fs.realpathSync.native;
  const scanRoot = path.resolve(workspace);
  let calls = 0;
  const counted = (...args) => {
    if (typeof args[0] === 'string' && args[0].startsWith(scanRoot)) calls += 1;
    return originalRealpath(...args);
  };
  fs.realpathSync = counted;
  fs.realpathSync.native = counted;
  const ctx = context();
  try {
    await ctx.scanReposAround(workspace, null);
  } finally {
    fs.realpathSync = originalRealpath;
    fs.realpathSync.native = originalNative;
  }
  assert.ok(calls <= 2, `the on-demand scan resolved ${calls} directories on the file system`);
  ctx.dispose();
});

test('v1.1.5 the initial scan reports a truncated scan once', async (t) => {
  resetSettings(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v115-truncate-once-'));
  t.after(() => { fs.rmSync(workspace, { recursive: true, force: true }); });
  for (let index = 0; index < 40; index += 1) {
    fs.mkdirSync(path.join(workspace, `plain-${index}`, 'nested'), { recursive: true });
  }
  // The clock is moved past the scan budget so that the scan really stops
  // early; otherwise the assertion below would hold without any truncation.
  const now = Date.now;
  let clock = 0;
  Date.now = () => clock;
  logs.length = 0;
  const ctx = context();
  try {
    const scan = ctx.discoverRepos([workspace]);
    clock += 3001;
    await scan;
    const reported = logs.filter((line) => line.includes('Repository scan stopped'));
    assert.equal(reported.length, 1, `the truncation is reported ${reported.length} times`);
  } finally {
    Date.now = now;
    ctx.dispose();
  }
});

test('v1.1.5 a dynamically registered repository survives the next scan on a case-insensitive file system', async (t) => {
  resetSettings(t);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-v115-dynamic-win-'));
  const workspace = path.join(base, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  // The repository sits next to the workspace, so only the dynamic registration
  // can keep it in the list.
  const outside = repository(path.join(base, 'outside'));
  const ctx = context();
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  setNormalizedPathCacheOptions({ reset: true });
  try {
    await ctx.discoverRepos([workspace]);
    ctx.registerRepo(outside);
    assert.equal(ctx.repos.length, 1, 'the dynamically registered repository is listed');
    await ctx.discoverRepos([workspace]);
    assert.equal(ctx.repos.length, 1, 'the dynamically registered repository is not dropped by the next scan');
    assert.ok(ctx.repos.some((repo) => ctx.normalizeRoot(repo.root) === ctx.normalizeRoot(outside)), 'the known repository is still the same one');
  } finally {
    Object.defineProperty(process, 'platform', originalPlatform);
    setNormalizedPathCacheOptions({ reset: true });
  }
  ctx.dispose();
});

test('v1.1.5 the scan key ignores the case on a case-insensitive file system', async (t) => {
  resetSettings(t);
  const ctx = context();
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  try {
    assert.equal(ctx._scanKey('/Repo/Sub'), ctx._scanKey('/repo/sub'), 'the scan key ignores the case');
  } finally {
    Object.defineProperty(process, 'platform', originalPlatform);
  }
  ctx.dispose();
});
