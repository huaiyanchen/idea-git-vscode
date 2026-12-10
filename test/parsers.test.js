'use strict';
const test = require('node:test');
const assert = require('node:assert');
const {
  LOG_SEP,
  LOG_REC,
  parseStatusPorcelainV2,
  parseLogWithGraph,
  parseRefs,
  parseUnifiedDiffHunks,
  buildPatchFromSelectedHunks,
  scanBeforeCommitIssues,
} = require('../out/git/parsers');
const { Repo } = require('../out/git/repo');

test('parseStatusPorcelainV2 parses branch, ahead/behind, tracked, renamed, conflicted, and untracked entries', () => {
  const raw = [
    '# branch.oid 1234567890abcdef1234567890abcdef12345678',
    '# branch.head main',
    '# branch.upstream origin/main',
    '# branch.ab +2 -1',
    '1 .M N... 100644 100644 100644 aaa bbb src/app.js',
    '2 R. N... 100644 100644 100644 aaa bbb R100 src/new.js\tsrc/old.js',
    'u UU N... 100644 100644 100644 100644 aaa bbb ccc src/conflict.js',
    '? src/untracked.js',
  ].join('\n');

  const st = parseStatusPorcelainV2(raw);
  assert.equal(st.branch, 'main');
  assert.equal(st.upstream, 'origin/main');
  assert.equal(st.ahead, 2);
  assert.equal(st.behind, 1);
  assert.equal(st.entries.length, 4);
  assert.equal(st.entries[0].status, 'M');
  assert.equal(st.entries[1].status, 'R');
  assert.equal(st.entries[1].origPath, 'src/old.js');
  assert.equal(st.entries[2].conflicted, true);
  assert.equal(st.entries[3].untracked, true);
});

test('parseLogWithGraph parses commits, merge flag, and decorations', () => {
  const line = `* ${LOG_REC}` + [
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb cccccccccccccccccccccccccccccccccccccccc',
    'Alice', 'alice@example.com', '2026-12-09T10:00:00Z',
    'Bob', 'bob@example.com', '2026-12-09T10:05:00Z',
    'HEAD -> main, tag: v1.0.2, origin/main',
    'feat: merge feature',
  ].join(LOG_SEP);

  const commits = parseLogWithGraph(line);
  assert.equal(commits.length, 1);
  assert.equal(commits[0].isMerge, true);
  assert.equal(commits[0].differentCommitter, true);
  assert.equal(commits[0].refs.length, 3);
  assert.equal(commits[0].refs[0].type, 'head');
  assert.equal(commits[0].refs[1].type, 'tag');
  assert.equal(commits[0].refs[2].type, 'remote');
});

test('parseRefs groups local, remote, and tags while skipping remote HEAD', () => {
  const raw = [
    ['refs/heads/main', 'main', '111', 'origin/main', '[ahead 1, behind 2]', '*', '2026-12-09T00:00:00Z', 'init'].join(LOG_SEP),
    ['refs/remotes/origin/HEAD', 'origin/HEAD', '111', '', '', ' ', '2026-12-09T00:00:00Z', 'init'].join(LOG_SEP),
    ['refs/remotes/origin/main', 'origin/main', '222', '', '', ' ', '2026-12-09T00:00:00Z', 'remote'].join(LOG_SEP),
    ['refs/tags/v1.0.2', 'v1.0.2', '111', '', '', ' ', '2026-12-09T00:00:00Z', 'release'].join(LOG_SEP),
  ].join('\n');

  const refs = parseRefs(raw);
  assert.equal(refs.local.length, 1);
  assert.equal(refs.local[0].ahead, 1);
  assert.equal(refs.local[0].behind, 2);
  assert.equal(refs.remote.length, 1);
  assert.equal(refs.tags.length, 1);
});

test('parseUnifiedDiffHunks and buildPatchFromSelectedHunks select individual chunks', () => {
  const diff = [
    'diff --git a/foo.js b/foo.js',
    '--- a/foo.js',
    '+++ b/foo.js',
    '@@ -1,3 +1,3 @@',
    ' a',
    '-b',
    '+B',
    ' c',
    '@@ -10,2 +10,3 @@',
    ' x',
    '+y',
    ' z',
    '',
  ].join('\n');

  const parsed = parseUnifiedDiffHunks(diff);
  assert.equal(parsed.hunks.length, 2);
  const patch = buildPatchFromSelectedHunks(parsed, [1]);
  assert.ok(patch.includes('@@ -10,2 +10,3 @@'));
  assert.ok(!patch.includes('@@ -1,3 +1,3 @@'));
});

test('scanBeforeCommitIssues detects conflict markers, TODO/FIXME, console.log, and debugger with or without semicolon', () => {
  const diff = [
    '+++ b/src/demo.js',
    '+// TODO: clean up',
    '+debugger',
    '+debugger;',
    '+console.log(123)',
    '+<<<<<<< HEAD',
  ].join('\n');

  const issues = scanBeforeCommitIssues(diff);
  assert.equal(issues.length, 5);
  assert.deepEqual(
    issues.map((i) => i.kind),
    ['todo', 'debug', 'debug', 'debug', 'conflict']
  );
});

test('Repo bounded cache evicts oldest entry when limit is exceeded', () => {
  const repo = new Repo(__dirname);
  const cache = new Map();
  repo._setBoundedCache(cache, 'a', 1, 2);
  repo._setBoundedCache(cache, 'b', 2, 2);
  repo._setBoundedCache(cache, 'c', 3, 2);
  assert.equal(cache.size, 2);
  assert.equal(cache.has('a'), false);
  assert.equal(cache.get('b'), 2);
  assert.equal(cache.get('c'), 3);
});
