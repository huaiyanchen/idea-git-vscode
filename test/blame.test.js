'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const Module = require('module');
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return {};
  return originalLoad.call(this, request, parent, isMain);
};

const cliPath = require.resolve('../src/git/cli');
const captured = [];
require.cache[cliPath] = {
  id: cliPath,
  filename: cliPath,
  loaded: true,
  exports: {
    runGit: async (cwd, args) => { captured.push(args); return { code: 0, stdout: '', stderr: '' }; },
    GitError: class GitError extends Error {},
    setOutputChannel() {},
    logConsole() {},
  },
};
delete require.cache[require.resolve('../src/git/repo')];
const { Repo } = require('../src/git/repo');
const { blameColor } = require('../src/ui/blame');
const { renderCompareHtml } = require('../src/ui/compareView');
Module._load = originalLoad;

test('git blame command line honours -w, -M and -C', async () => {
  captured.length = 0;
  const repo = new Repo('/tmp/idea-blame');
  await repo.getBlame('a.txt');
  const args = captured[0];
  assert.ok(args.includes('-w'), 'missing -w');
  assert.ok(args.includes('-M'), 'missing -M');
  assert.ok(args.includes('-C'), 'missing -C');
});

test('blame heatmap colours are quantized to a bounded number of buckets', () => {
  const entries = Array.from({ length: 500 }, (_, i) => ({
    sha: 'a'.repeat(40),
    author: `author-${i % 40}`,
    authorTime: 1600000000000 + i * 1000,
  }));
  const oldest = Math.min(...entries.map((e) => e.authorTime));
  const newest = Math.max(...entries.map((e) => e.authorTime));
  const ageColors = new Set(entries.map((e) => blameColor(e, 'age', oldest, newest)));
  assert.ok(ageColors.size <= 8, `age heatmap must use at most 8 buckets, got ${ageColors.size}`);
  const authorColors = new Set(entries.map((e) => blameColor(e, 'author', oldest, newest)));
  assert.ok(authorColors.size <= 8, `author heatmap must use at most 8 buckets, got ${authorColors.size}`);
});

test('the same author keeps the same colour in different files', () => {
  const entry = { sha: 'b'.repeat(40), author: 'alice', authorTime: 1600000000000 };
  const first = blameColor(entry, 'author', 0, 1);
  const second = blameColor({ ...entry, author: 'alice' }, 'author', 0, 2);
  assert.equal(first, second);
});

test('compare panel renders the swap action, both sides and the file tree', () => {
  const html = renderCompareHtml('nonce', {
    leftRef: 'main',
    rightRef: 'feature',
    left: [{ sha: 'a'.repeat(40), subject: 'only main', authorName: 'Ann' }],
    right: [{ sha: 'b'.repeat(40), subject: 'only feature', authorName: 'Bob' }],
    files: [{ path: 'src/a.js', status: 'M' }],
    fileTree: { children: [{ label: 'src', path: 'src', children: [], files: [{ path: 'src/a.js', status: 'M' }] }], files: [] },
  }, { compareOnlyIn: 'Only in {ref}', compareSwapBranches: 'Swap Branches', compareChangedFiles: 'Changed Files' });
  assert.ok(html.includes('Swap Branches'));
  assert.ok(html.includes('only main'));
  assert.ok(html.includes('only feature'));
  assert.ok(html.includes('src/a.js'));
  assert.ok(html.includes("type:'swap'"));
  assert.ok(html.includes("type:'diff'"));
});

test('conflict resolution opens the native merge editor with a diff fallback', () => {
  const source = fs.readFileSync(require.resolve('../src/commands'), 'utf8');
  assert.ok(source.includes('git.openMergeEditor'));
  assert.ok(source.includes("makeBlobUri(repo.root, ':1'"));
  assert.ok(source.includes("makeBlobUri(repo.root, ':3'"));
  assert.ok(source.includes("setContext', 'mergeEditorAvailable', false"));
  assert.ok(!source.includes('_open.mergeEditor'));
});

test('blame options use the global configuration target', () => {
  const source = fs.readFileSync(require.resolve('../src/commands'), 'utf8');
  assert.ok(!source.includes('ConfigurationTarget.Workspace'));
  assert.ok(source.includes('ConfigurationTarget.Global'));
});
