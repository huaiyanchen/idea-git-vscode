'use strict';
const test = require('node:test');
const assert = require('node:assert');
const pkg = require('../package.json');
const fs = require('fs');
const { tabKey, smartDate, aggregateRefs, buildDirectoryTree, computeGraph } = require('../src/ui/logModel');
const Module = require('module');
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) { if (request === 'vscode') return {}; return originalLoad.call(this, request, parent, isMain); };
const { buildCommitModel } = require('../src/views/commitPanel');
Module._load = originalLoad;

test('the panel, Git submenu and all context mounts are contributed', () => {
  const changelog = fs.readFileSync(require.resolve('../CHANGELOG.md'), 'utf8');
  const latest = (changelog.match(/^##\s+(\d+\.\d+\.\d+)/m) || [])[1];
  assert.equal(pkg.version, latest, 'the package version matches the newest changelog entry');
  assert.ok(pkg.contributes.viewsContainers.panel.some(x => x.id === 'ideaGitPanel'));
  assert.ok(pkg.contributes.views.ideaGitPanel.some(x => x.id === 'ideaGit.panelLog' && x.type === 'webview'));
  assert.ok(pkg.contributes.submenus.some(x => x.id === 'ideaGit.fileMenu' && x.label === '%submenu.git.label%'));
  assert.ok(require('../package.nls.json')['submenu.git.label']);
  assert.ok(require('../package.nls.zh-cn.json')['submenu.git.label']);
  for (const menu of ['editor/context', 'explorer/context', 'editor/title/context']) assert.ok(pkg.contributes.menus[menu].some(x => x.submenu === 'ideaGit.fileMenu'));
});

test('new context commands exist in declarations, implementation and submenu', () => {
  const fs = require('fs');
  const source = fs.readFileSync(require.resolve('../src/commands'), 'utf8');
  const declared = new Set(pkg.contributes.commands.map(x => x.command));
  const mounted = pkg.contributes.menus['ideaGit.fileMenu'].map(x => x.command);
  for (const id of ['commitFile', 'compareWithBranchOrTag', 'showCurrentRevision', 'resetHeadDialog', 'cloneRepo']) {
    assert.ok(declared.has(`ideaGit.${id}`)); assert.ok(source.includes(`reg('ideaGit.${id}'`)); assert.ok(mounted.includes(`ideaGit.${id}`));
  }
});

test('log tab key includes paths and filter and never aliases file histories', () => {
  const repo = { root: '/work/repo' };
  assert.notEqual(tabKey(repo, '__ALL__', { paths: 'a.js' }), tabKey(repo, '__ALL__', { paths: 'b.js' }));
  assert.equal(tabKey(repo, '__ALL__', { paths: 'a.js', skip: 20 }), tabKey(repo, '__ALL__', { paths: 'a.js', skip: 200 }));
});

test('multi repo refs include repository suffix data, remotes and favorite ordering', () => {
  const repos = [
    { root: '/a', name: 'alpha', state: { branch: 'main', refs: { local: [{ name: 'main' }, { name: 'z' }], remote: [{ name: 'origin/main' }], tags: [{ name: 'v1' }] } } },
    { root: '/b', name: 'beta', state: { branch: 'dev', refs: { local: [{ name: 'dev' }], remote: [], tags: [] } } },
  ];
  const groups = aggregateRefs(repos, (root, name) => name === 'z');
  assert.equal(groups.find(x => x.kind === 'favorite').items[0].name, 'z');
  assert.ok(groups.some(x => x.title === 'Remote / origin'));
  assert.ok(groups.flatMap(x => x.items).every(x => x.repoName));
});

test('tags are listed newest first (numeric-aware), not alphabetically', () => {
  const repo = { root: '/r', name: 'repo', state: { branch: 'main', refs: {
    local: [], remote: [],
    tags: [{ name: 'v1.9' }, { name: 'v1.10' }, { name: 'v1.1.6' }, { name: 'v1.1.5' }, { name: 'v1.2.0' }, { name: 'beta' }],
  } } };
  const groups = aggregateRefs([repo], () => false);
  const tagGroup = groups.find((g) => g.kind === 'tag');
  const names = tagGroup.items.map((x) => x.name);
  assert.deepEqual(names, ['v1.10', 'v1.9', 'v1.2.0', 'v1.1.6', 'v1.1.5', 'beta']);
});

test('changed files directory tree and graph parents are pure models', () => {
  const tree = buildDirectoryTree([{ path: 'src/a/x.js' }, { path: 'src/b/y.js' }, { path: 'README.md' }]);
  assert.equal(tree.children[0].label, 'src'); assert.equal(tree.files[0].path, 'README.md');
  const graph = computeGraph([{ sha: 'c', parents: ['a', 'b'] }, { sha: 'b', parents: [] }, { sha: 'a', parents: [] }]);
  assert.equal(graph[0].isMerge, true); assert.equal(graph[0].edges.length, 2);
  assert.ok(smartDate(new Date()).startsWith('Today'));
});

test('commit model supports directory targets and IDEA file counts', () => {
  const repo = { root: '/r', name: 'repo', state: { branch: 'main', operation: 'none', entries: [{ path: 'src/a.js', status: 'M' }, { path: 'src/b.js', status: 'M' }, { path: 'new.txt', status: '?', untracked: true }] } };
  const model = buildCommitModel([repo], { activeId: 'default', lists: [{ id: 'default', name: 'Changes' }], assignments: {} });
  assert.equal(model.groups[0].count, 2); assert.equal(model.groups[1].count, 1);
  const ids = model.groups.flatMap(g => g.fileIds).filter(id => id.slice(id.indexOf('::') + 2).startsWith('src/'));
  assert.deepEqual(ids.sort(), ['/r::src/a.js', '/r::src/b.js']);
});
