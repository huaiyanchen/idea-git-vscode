'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const pkg = require('../package.json');
const en = require('../package.nls.json');
const zh = require('../package.nls.zh-cn.json');

test('package.json declares a valid VS Code extension', () => {
  assert.equal(pkg.main, './out/extension.js');
  assert.ok(pkg.engines && pkg.engines.vscode, 'missing engines.vscode');
  assert.ok(pkg.contributes && pkg.contributes.commands, 'missing commands');
  assert.ok(pkg.contributes.views, 'missing views');
});

test('every declared command has a title key resolvable in both locales', () => {
  for (const cmd of pkg.contributes.commands) {
    const marker = cmd.title;
    assert.ok(marker.startsWith('%') && marker.endsWith('%'), `bad title marker: ${marker}`);
    const key = marker.slice(1, -1);
    assert.ok(key in en, `en missing key: ${key}`);
    assert.ok(key in zh, `zh missing key: ${key}`);
  }
});

test('all %key% markers used in package.json resolve in nls files', () => {
  const used = new Set();
  JSON.stringify(pkg, (k, v) => {
    if (typeof v === 'string' && v.startsWith('%') && v.endsWith('%')) used.add(v);
    return v;
  });
  assert.ok(used.size > 0, 'no localized markers found');
  for (const marker of used) {
    const key = marker.slice(1, -1);
    assert.ok(key in en, `en missing key: ${key}`);
    assert.ok(key in zh, `zh missing key: ${key}`);
  }
});

test('out/ build output mirrors src/', () => {
  const srcDir = path.join(root, 'src');
  const outDir = path.join(root, 'out');
  assert.ok(fs.existsSync(outDir), 'out/ not built');
  const files = fs.readdirSync(srcDir, { recursive: true }).filter((f) => f.endsWith('.js'));
  assert.ok(files.length > 0, 'no src js files');
  for (const f of files) {
    assert.ok(fs.existsSync(path.join(outDir, f)), `missing built file: ${f}`);
  }
});

test('extension entry and key modules exist in out/', () => {
  for (const f of ['extension.js', 'commands.js', 'context.js', 'i18n.js']) {
    assert.ok(fs.existsSync(path.join(root, 'out', f)), `missing out/${f}`);
    assert.ok(fs.statSync(path.join(root, 'out', f)).size > 0, `empty out/${f}`);
  }
});

test('refSortFlag maps every branchSort option to a real sort flag', () => {
  const { refSortFlag } = require('../src/git/repo');
  assert.equal(refSortFlag('refname'), '--sort=refname');
  assert.equal(refSortFlag('committerdate'), '--sort=-creatordate');
  assert.equal(refSortFlag('protectcurrentbranch'), '--sort=-creatordate');
  assert.equal(refSortFlag(undefined), '--sort=-creatordate');
});

test('protectcurrentbranch pins the current branch to the top of the local list', () => {
  const { pinCurrentBranch } = require('../src/git/repo');
  const local = [{ name: 'feature', isCurrent: false }, { name: 'main', isCurrent: true }, { name: 'dev', isCurrent: false }];
  pinCurrentBranch(local);
  assert.deepEqual(local.map((r) => r.name), ['main', 'feature', 'dev']);
  pinCurrentBranch([{ name: 'x', isCurrent: false }]);
});

test('documentation version sections follow the rules (CHANGELOG strictly descending, README exactly one)', () => {
  const versionHeaderGlobal = /^## (?:v)?(\d+)\.(\d+)\.(\d+)\b/gm;
  const versionHeader = /^## (?:v)?(\d+)\.(\d+)\.(\d+)\b/m;
  const headersOf = (file) => {
    const found = [];
    for (const m of fs.readFileSync(path.join(root, file), 'utf8').matchAll(versionHeaderGlobal)) found.push(m[0]);
    return found;
  };
  const versionsOf = (headers) => headers.map((h) => h.match(versionHeader).slice(1).map(Number));
  const before = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

  const changelog = versionsOf(headersOf('CHANGELOG.md'));
  assert.ok(changelog.length >= 2, `CHANGELOG.md needs at least two version sections: ${changelog.length}`);
  assert.deepEqual(changelog, changelog.slice().sort(before).reverse(), `CHANGELOG.md sections are not strictly descending`);
  assert.deepEqual(changelog[0], pkg.version.split('.').map(Number), `CHANGELOG.md newest section (${changelog[0]}) does not match package.json version ${pkg.version}`);

  const readme = versionsOf(headersOf('README.md'));
  assert.equal(readme.length, 1, `README.md must hold exactly one version section (condensed); found ${readme.length}: ${readme.join(', ')}`);
  assert.deepEqual(readme[0], pkg.version.split('.').map(Number), `README.md version section (${readme[0]}) does not match package.json version ${pkg.version}`);
});

// The public repository must not carry the private project names or personal
// Windows paths of whoever built it. The tokens are assembled from segments so
// this guard never matches itself.
const INTERNAL_NAMES = [
  ['fine', 'do'].join(''),
  ['hxx', '-dev'].join(''),
  ['sell', 'std'].join(''),
  ['order', 'center'].join(''),
  ['timer', 'task'].join(''),
];
const PERSONAL_PATHS = [
  ['d:', '\\', 'fine', 'dev'].join(''),
  ['f:', '\\', 'my', 'dev'].join(''),
  ['c:', '\\', 'users', '\\', 'hy', 'c'].join(''),
  ['hy', 'c/'].join(''),
];

function scannedFiles() {
  const files = ['README.md', 'CHANGELOG.md', 'STATUS.md'].map((name) => path.join(root, name));
  for (const directory of ['src', 'test']) {
    for (const entry of fs.readdirSync(path.join(root, directory), { recursive: true })) {
      if (/\.(?:js|json)$/.test(entry)) files.push(path.join(root, directory, entry));
    }
  }
  return files;
}

test('the public repository carries no internal project names or personal paths', () => {
  const forbidden = [...INTERNAL_NAMES, ...PERSONAL_PATHS];
  const offenders = [];
  for (const file of scannedFiles()) {
    const text = fs.readFileSync(file, 'utf8').toLowerCase();
    for (const token of forbidden) {
      if (text.includes(token)) offenders.push(`${path.relative(root, file)}: ${token}`);
    }
  }
  assert.deepEqual(offenders, [], `internal names or personal paths found:\n${offenders.join('\n')}`);
});
