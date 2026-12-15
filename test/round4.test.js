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
  if (request === 'vscode') {
    return {
      workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }) },
      env: { language: 'en' },
      window: {},
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};
const { DICT } = require('../src/i18n');
const shelfStore = require('../src/git/shelf');
const { LogSession } = require('../src/ui/logPanel');
const { aggregateRefs } = require('../src/ui/logModel');
Module._load = originalLoad;

function git(root, ...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

function setupRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-round4-'));
  git(root, 'init');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(root, 'a.txt'), 'one\n');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'base');
  return root;
}

function fakeRepo(count) {
  const commits = [];
  for (let i = 0; i < count; i++) {
    commits.push({
      sha: String(i).padStart(40, '0'),
      parents: [],
      subject: `commit ${i}`,
      authorName: 'Tester',
      authorDate: '2024-01-01T10:00:00Z',
      commitDate: new Date(Date.UTC(2024, 0, 1, 0, 0, 0) + i * 60000).toISOString(),
      refs: [],
    });
  }
  return {
    root: '/fake/repo',
    name: 'repo',
    state: { branch: 'main', ahead: 0, behind: 0, refs: { local: [], remote: [], tags: [] } },
    getLog: async () => commits,
  };
}

test('i18n dictionaries keep English and Chinese values in their own locale (T3)', () => {
  const enKeys = Object.keys(DICT.en).sort();
  const zhKeys = Object.keys(DICT.zh).sort();
  assert.deepEqual(enKeys, zhKeys, 'en and zh dictionaries must expose the same keys');
  const expectations = {
    logShowLongEdges: ['Show Long Edges', '显示长边'],
    shelfUnshelve: ['Unshelve', '取消搁置'],
    ctxCompareVersions: ['Compare Versions…', '比较版本…'],
    logViewOptions: ['View Options', '视图选项'],
  };
  for (const [key, [enValue, zhValue]] of Object.entries(expectations)) {
    assert.equal(DICT.en[key], enValue, `en.${key}`);
    assert.equal(DICT.zh[key], zhValue, `zh.${key}`);
  }
});

test('log panel loadMore appends rows and stops when there is nothing more (T1/T2)', async () => {
  const messages = [];
  const webview = { postMessage: (msg) => messages.push(msg) };
  const ctx = { isFavoriteBranch: () => false, _loadState: () => ({}) };
  const session = new LogSession(ctx, webview, [fakeRepo(300)], { branch: '__ALL__' });

  await session.push();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, 'data');
  assert.equal(messages[0].commits.length, 200);
  assert.equal(messages[0].hasMore, true, 'the data message must carry the hasMore flag');

  await session.handle({ type: 'loadMore' });
  assert.equal(messages.length, 2, 'loadMore must be accepted while hasMore is true');
  assert.equal(messages[1].append, true);
  assert.equal(messages[1].commits.length, 100, 'only the new rows are appended');
  assert.equal(messages[1].hasMore, false);

  await session.handle({ type: 'loadMore' });
  assert.equal(messages.length, 2, 'loadMore must be rejected once hasMore is false');
});

test('HEAD branch entry reports ahead/behind and upstream gone (R8)', () => {
  const repo = {
    root: '/r',
    name: 'r',
    state: {
      branch: 'main',
      ahead: 3,
      behind: 2,
      refs: { local: [{ name: 'main', ahead: 3, behind: 2, gone: true }], remote: [], tags: [] },
    },
  };
  const groups = aggregateRefs([repo], () => false);
  const head = groups.find((g) => g.kind === 'scope').items[0];
  assert.equal(head.ahead, 3);
  assert.equal(head.behind, 2);
  assert.equal(head.gone, true);
});

test('shelving a deleted file removes it from the work tree and can be restored (T4)', async () => {
  const root = setupRepo();
  try {
    fs.unlinkSync(path.join(root, 'a.txt'));
    const repo = { root, gitDir: path.join(root, '.git'), state: { refs: { local: [] } }, refresh: async () => {} };
    const entry = await shelfStore.shelve(repo, 'deleted file', [], true, { confirm: async () => true });
    assert.ok(entry, 'shelve must produce an entry');
    assert.equal(fs.existsSync(path.join(root, 'a.txt')), false, 'deleted file must stay deleted');
    const patch = fs.readFileSync(path.join(shelfStore.shelfDir(repo), entry.patchName), 'utf8');
    assert.ok(patch.includes('deleted file mode'), 'the patch must record a deleted file mode');
    // Unshelving restores the shelved state, so the file is back with its
    // original content.
    await shelfStore.unshelve(repo, entry.id, false);
    assert.equal(fs.existsSync(path.join(root, 'a.txt')), true, 'the shelved file is restored');
    assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8').replace(/\r\n/g, '\n'), 'one\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('shelf patch can be filtered down to a single file (T5)', () => {
  const patch = [
    'diff --git a/a.txt b/a.txt',
    'index 1111111..2222222 100644',
    '--- a/a.txt',
    '+++ b/a.txt',
    '@@ -1 +1 @@',
    '-one',
    '+ONE',
    'diff --git a/b.txt b/b.txt',
    'index 3333333..4444444 100644',
    '--- a/b.txt',
    '+++ b/b.txt',
    '@@ -1 +1 @@',
    '-two',
    '+TWO',
    '',
  ].join('\n');
  const filtered = shelfStore.filterPatchByFile(patch, 'b.txt');
  assert.ok(filtered.includes('b/b.txt'));
  assert.ok(!filtered.includes('a/a.txt'));
});

