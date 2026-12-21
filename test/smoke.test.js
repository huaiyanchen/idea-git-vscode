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

test('CHANGELOG.md and README.md version sections are strictly descending (newest first)', () => {
  const versionHeaderGlobal = /^## (?:v)?(\d+)\.(\d+)\.(\d+)\b/gm;
  const versionHeader = /^## (?:v)?(\d+)\.(\d+)\.(\d+)\b/m;
  const parse = (text, file) => {
    const found = [];
    for (const m of text.matchAll(versionHeaderGlobal)) found.push(m[0]);
    assert.ok(found.length >= 2, `${file} has too few version sections: ${found.join(', ')}`);
    return found;
  };
  const pkgVersion = [pkg.version.split('.').map(Number)];
  const before = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  const check = (file, headers) => {
    const versions = headers.map((h) => h.match(versionHeader).slice(1).map(Number));
    assert.deepEqual(versions, versions.slice().sort(before).reverse(), `${file} sections are not strictly descending: ${headers.join(', ')}`);
    assert.deepEqual(versions[0], pkgVersion[0], `${file} newest section (${versions[0]}) does not match package.json version ${pkg.version}`);
  };
  check('CHANGELOG.md', parse(fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8'), 'CHANGELOG.md'));
  check('README.md', parse(fs.readFileSync(path.join(root, 'README.md'), 'utf8'), 'README.md'));
});
