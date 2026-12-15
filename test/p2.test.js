'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const pkg = require('../package.json');
const Module = require('module');const load=Module._load;Module._load=function(r,p,m){return r==='vscode'?{}:load.call(this,r,p,m)};
const { buildCompareModel } = require('../src/ui/compareView');
const actions = require('../src/git/actions');
const { Repo } = require('../src/git/repo');Module._load=load;

function git(root, ...args) { return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim(); }
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-compare-'));
  git(root, 'init'); git(root, 'config', 'user.email', 'test@example.com'); git(root, 'config', 'user.name', 'Test');
  fs.writeFileSync(path.join(root, 'a.txt'), 'one\n'); fs.writeFileSync(path.join(root, 'b.txt'), 'one\n'); git(root, 'add', '.'); git(root, 'commit', '-m', 'base');
  git(root, 'checkout', '-b', 'other'); fs.writeFileSync(path.join(root, 'other.txt'), 'other\n'); git(root, 'add', '.'); git(root, 'commit', '-m', 'other only');
  git(root, 'checkout', 'master'); fs.writeFileSync(path.join(root, 'a.txt'), 'one\ncurrent\n'); fs.writeFileSync(path.join(root, 'b.txt'), 'one\ncurrent\n'); git(root, 'add', '.'); git(root, 'commit', '-m', 'current only');
  return root;
}

test('P2 commands and blame configuration are declared bilingually', () => {
  const en = require('../package.nls.json'), zh = require('../package.nls.zh-cn.json');
  for (const id of ['compareVersions', 'revertSelectedChanges', 'blameOptions']) {
    assert.ok(pkg.contributes.commands.some(c => c.command === `ideaGit.${id}`));
    assert.ok(en[`cmd.ideaGit.${id}`] && zh[`cmd.ideaGit.${id}`]);
  }
  for (const key of ['blameColorMode', 'blameDetectMoves', 'blameDetectCopies']) assert.ok(pkg.contributes.configuration.properties[`ideaGit.${key}`]);
  const log = fs.readFileSync(require.resolve('../src/ui/logPanel'), 'utf8');
  for (const command of ['ideaGit.rebaseInteractive', 'ideaGit.commitSquash', 'ideaGit.compareVersions', 'ideaGit.commitReword']) assert.ok(log.includes(command));
});

test('compare model lists exclusive commits and all changed files', async (t) => {
  const root = setup(); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = new Repo(root); await repo.refresh();
  const model = await buildCompareModel(repo, 'master', 'other');
  assert.deepEqual(model.left.map(c => c.subject), ['current only']);
  assert.deepEqual(model.right.map(c => c.subject), ['other only']);
  assert.deepEqual(model.files.map(f => f.path).sort(), ['a.txt', 'b.txt', 'other.txt']);
});

test('revert selected changes affects only the chosen file', async (t) => {
  const root = setup(); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = new Repo(root); await repo.refresh(); const sha = repo.state.headOid;
  await actions.revertCommitFile(repo, sha, 'a.txt');
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'one\r\n');
  assert.equal(fs.readFileSync(path.join(root, 'b.txt'), 'utf8'), 'one\ncurrent\n');
});

test('Log and Commit webview clients parse as JavaScript', () => {
  for (const [file, key] of [['../src/ui/logPanel.js', 'LOG_CLIENT_JS'], ['../src/views/commitPanel.js', 'COMMIT_CLIENT_JS']]) {
    const source = fs.readFileSync(require.resolve(file), 'utf8');
    const match = source.match(new RegExp('const ' + key + ' = (?:String\\.raw)?`([\\s\\S]*?)`;\\n'));
    assert.ok(match); assert.doesNotThrow(() => new Function(match[1]));
  }
});
