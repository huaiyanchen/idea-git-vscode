'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const Module = require('module');
const originalLoad = Module._load;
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
const shelfStore = require('../src/git/shelf');
const { computeGraph, aggregateRefs, buildDirectoryTree } = require('../src/ui/logModel');
const { renderCompareHtml } = require('../src/ui/compareView');
const { COMMIT_CLIENT_JS } = require('../src/views/commitPanel');
Module._load = originalLoad;

function git(root, ...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

function setupRepo(files = { 'a.txt': 'one\n' }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-round5-'));
  git(root, 'init');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'config', 'core.autocrlf', 'false');
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(root, name), content);
  }
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'base');
  return root;
}

function fakeRepo(root) {
  return {
    root,
    gitDir: path.join(root, '.git'),
    state: { refs: { local: [] } },
    refresh: async () => {},
  };
}

test('shelve and unshelve round trip restores a deleted file (S1)', async () => {
  const root = setupRepo();
  try {
    fs.unlinkSync(path.join(root, 'a.txt'));
    const repo = fakeRepo(root);
    const entry = await shelfStore.shelve(repo, 'deleted file', [], true, { confirm: async () => true });
    assert.equal(fs.existsSync(path.join(root, 'a.txt')), false, 'the file is shelved away');
    const patch = fs.readFileSync(path.join(shelfStore.shelfDir(repo), entry.patchName), 'utf8');
    assert.ok(patch.includes('deleted file mode'), 'the patch records the deletion');
    await shelfStore.unshelve(repo, entry.id, false);
    assert.equal(fs.existsSync(path.join(root, 'a.txt')), true, 'unshelve restores the file');
    assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8').replace(/\r\n/g, '\n'), 'one\n', 'the restored content is identical');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('shelve and unshelve round trip restores renames and modified files (S2)', async () => {
  const root = setupRepo({ 'old.txt': 'one\ntwo\n', 'keep.txt': 'keep\n' });
  try {
    git(root, 'mv', 'old.txt', 'new.txt');
    fs.writeFileSync(path.join(root, 'new.txt'), 'one\ntwo\nthree\n');
    fs.writeFileSync(path.join(root, 'keep.txt'), 'keep2\n');
    const repo = fakeRepo(root);
    const entry = await shelfStore.shelve(repo, 'renamed', [], true, { confirm: async () => true });
    // The work tree is cleaned: the original path is back, the new path is gone
    // and the modified file is reverted.
    assert.equal(fs.existsSync(path.join(root, 'old.txt')), true, 'the original path is restored');
    assert.equal(fs.existsSync(path.join(root, 'new.txt')), false, 'the renamed file is shelved away');
    assert.equal(fs.readFileSync(path.join(root, 'keep.txt'), 'utf8').replace(/\r\n/g, '\n'), 'keep\n', 'the modified file is reverted');

    await shelfStore.unshelve(repo, entry.id, false);
    assert.equal(fs.existsSync(path.join(root, 'old.txt')), false, 'the rename is restored');
    assert.equal(fs.existsSync(path.join(root, 'new.txt')), true, 'the renamed file is back');
    assert.equal(fs.readFileSync(path.join(root, 'new.txt'), 'utf8').replace(/\r\n/g, '\n'), 'one\ntwo\nthree\n');
    assert.equal(fs.readFileSync(path.join(root, 'keep.txt'), 'utf8').replace(/\r\n/g, '\n'), 'keep2\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('shelf handles paths that contain spaces (L3)', async () => {
  const root = setupRepo({ 'with space.txt': 'one\n', 'plain.txt': 'plain\n' });
  try {
    fs.writeFileSync(path.join(root, 'with space.txt'), 'one\nchanged\n');
    const repo = fakeRepo(root);
    const entry = await shelfStore.shelve(repo, 'spaces', [], true, { confirm: async () => true });
    const files = await shelfStore.files(repo, entry.id);
    assert.ok(files.some((f) => f.path === 'with space.txt'), `unexpected file list: ${JSON.stringify(files)}`);
    const patch = fs.readFileSync(path.join(shelfStore.shelfDir(repo), entry.patchName), 'utf8');
    const filtered = shelfStore.filterPatchByFile(patch, 'with space.txt');
    assert.ok(filtered.includes('with space.txt'));
    assert.ok(!filtered.includes('plain.txt'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the compare view ships the changed file tree to the webview (S3)', () => {
  const files = [{ path: 'src/app.ts', status: 'M' }, { path: 'src/util.ts', status: 'A' }];
  const model = {
    leftRef: 'main',
    rightRef: 'feature',
    left: [],
    right: [],
    files,
    fileTree: buildDirectoryTree(files),
  };
  const html = renderCompareHtml('nonce', model, {
    compareOnlyIn: 'Only in {ref}',
    compareSwapBranches: 'Swap Branches',
    compareChangedFiles: 'Changed Files',
  });
  assert.ok(html.includes('src/app.ts'), 'the file tree must be part of the payload');
  assert.ok(html.includes('src/util.ts'));
  assert.ok(html.includes('"fileTree"'), 'the serialized model must contain the fileTree property');
});

test('merge commits never produce a negative lane (M1)', () => {
  const commits = [
    { sha: 'm1', parents: ['p1'], repoRoot: '/r' },
    { sha: 'm2', parents: ['p1', 'p2'], repoRoot: '/r' },
  ];
  const layouts = computeGraph(commits);
  for (const layout of layouts) {
    for (const edge of layout.edges) {
      assert.ok(edge.to >= 0, 'edge target lane must not be negative');
      assert.ok(edge.from >= 0, 'edge source lane must not be negative');
    }
    assert.ok(layout.lanes >= 1);
  }
  assert.ok(layouts[1].lanes >= 2, 'a merge commit needs more than one lane');
});

test('the scope group exposes the current HEAD entry (M3)', () => {
  const repo = {
    root: '/repo',
    name: 'repo',
    state: { branch: 'main', ahead: 0, behind: 0, refs: { local: [], remote: [], tags: [] } },
  };
  const groups = aggregateRefs([repo], () => false);
  const scope = groups.find((group) => group.kind === 'scope');
  assert.ok(scope, 'the scope group exists');
  assert.equal(scope.items.length, 1, 'the scope group contains the HEAD entry');
  assert.equal(scope.items[0].filterVal, '/repo::__CURRENT__');
  assert.equal(scope.items[0].isCurrent, true);
});

function makeElement(id) {
  const listeners = new Map();
  const element = {
    id,
    style: {},
    dataset: {},
    value: '',
    textContent: '',
    innerHTML: '',
    checked: false,
    classList: {
      add() {},
      remove() {},
      toggle() {},
      contains() { return false; },
    },
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(handler);
    },
    removeEventListener() {},
    click() {
      for (const handler of listeners.get('click') || []) handler({ stopPropagation() {}, preventDefault() {} });
    },
    appendChild(child) { return child; },
    removeChild() {},
    focus() {},
    scrollIntoView() {},
    setAttribute() {},
    querySelector() { return makeElement('child'); },
    querySelectorAll() { return []; },
    getBoundingClientRect() { return { top: 0, left: 0, width: 10, height: 10, bottom: 10, right: 10 }; },
  };
  return element;
}

test('switching back to the Commit tab refreshes the list (M4)', () => {
  const elements = new Map();
  const posted = [];
  const doc = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeElement(id));
      return elements.get(id);
    },
    createElement() { return makeElement('created'); },
    addEventListener() {},
    querySelectorAll() { return []; },
  };
  const api = { postMessage: (msg) => posted.push(msg) };
  const factory = new Function('document', 'acquireVsCodeApi', 'window', `return (${COMMIT_CLIENT_JS})();`);
  factory(doc, () => api, undefined);
  const client = elements.get('tabCommit');
  assert.ok(client, 'the commit tab exists');
  // Switch to the shelf tab first, then back to the commit tab.
  elements.get('tabShelf').click();
  assert.equal(posted.some((m) => m.type === 'shelfList'), true, 'the shelf tab asks for the shelf list');
  posted.length = 0;
  client.click();
  assert.equal(posted.some((m) => m.type === 'refresh'), true, 'the commit tab asks for a refresh');
});

