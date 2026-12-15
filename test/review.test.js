'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const Module = require('module');
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return {};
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
  }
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

test('log panel html has no stray template marker and acquires the API once', () => {
  const source = fs.readFileSync(require.resolve('../src/ui/logPanel'), 'utf8');
  const html = source.slice(source.indexOf('function renderLogHtml'));
  assert.ok(!/^\+  <\/script>/m.test(html), 'stray + inside the inline script template');
  const apiCalls = (source.match(/acquireVsCodeApi\(\)/g) || []).length;
  assert.equal(apiCalls, 1, 'acquireVsCodeApi must be called exactly once');
  assert.ok(source.includes('window.__ideaGitApi'), 'second script must reuse the first api instance');
});

test('log session guards against stale responses and reports hasMore', () => {
  const source = fs.readFileSync(require.resolve('../src/ui/logPanel'), 'utf8');
  assert.ok(source.includes('this.pushSeq'), 'push must use a request sequence guard');
  assert.ok(source.includes('seq !== this.pushSeq'));
  assert.ok(source.includes('hasMore'), 'push must report hasMore');
  assert.ok(source.includes('previousCount'), 'loadMore must append instead of replacing');
});

test('the runtime i18n dictionaries expose the same keys in both locales', () => {
  const { DICT } = require('../src/i18n');
  const enKeys = Object.keys(DICT.en).sort();
  const zhKeys = Object.keys(DICT.zh).sort();
  assert.deepEqual(enKeys, zhKeys);
});

test('log panel handles every file level message it can send', () => {
  const source = fs.readFileSync(require.resolve('../src/ui/logPanel'), 'utf8');
  for (const type of ['diffCommitFile', 'revertSelectedChanges', 'cherryPickFile', 'getFileFromRev', 'fileHistory', 'copyPaths']) {
    assert.ok(source.includes(`type === '${type}'`) || source.includes(`'${type}'`), `missing handler for ${type}`);
  }
});

test('commit details render author time, committer and branch summary', () => {
  const source = fs.readFileSync(require.resolve('../src/ui/logPanel'), 'utf8');
  assert.ok(source.includes('detail.authorDateStr'), 'author time must be rendered');
  assert.ok(source.includes('detail.differentCommitter'), 'different committer must be rendered');
  assert.ok(source.includes('detail.committerName'));
  assert.ok(source.includes('detail.branches'));
  assert.ok(source.includes('state.activeDetails = msg.detail'));
});
