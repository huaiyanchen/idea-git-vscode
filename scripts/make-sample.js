'use strict';
// Generate a small sample git repository for extension F5 debugging.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const sampleDir = path.join(root, 'sample');

function git(args, opts = {}) {
  execFileSync('git', args, { cwd: sampleDir, stdio: 'pipe', ...opts });
}

function rm() {
  fs.rmSync(sampleDir, { recursive: true, force: true });
}

rm();
fs.mkdirSync(sampleDir, { recursive: true });

const base = 'main';
git(['init', '-q', '-b', base]);
git(['config', 'user.email', 'sample@example.com']);
git(['config', 'user.name', 'Sample User']);

const app = path.join(sampleDir, 'app');
fs.mkdirSync(app, { recursive: true });
fs.writeFileSync(path.join(app, 'main.js'), 'function main() {\n  console.log("hello");\n}\n');
fs.writeFileSync(path.join(sampleDir, 'README.md'), '# sample\n');
git(['add', '.']);
git(['commit', '-q', '-m', 'feat: initial commit']);

// Divergent branch with a feature, plus a stash and uncommitted changes.
git(['checkout', '-q', '-b', 'feature/login']);
fs.writeFileSync(path.join(app, 'login.js'), 'export function login() {\n  return true;\n}\n');
git(['add', 'app/login.js']);
git(['commit', '-q', '-m', 'feat(login): add login module']);

git(['checkout', '-q', base]);
fs.writeFileSync(path.join(app, 'main.js'), 'function main() {\n  console.log("hello v2");\n}\n');
git(['add', 'app/main.js']);
git(['stash', '-q', '-u', '-m', 'wip: main.js tweak']);

// Leave TODO.md as an uncommitted working-tree change for F5 debugging.
fs.writeFileSync(path.join(sampleDir, 'TODO.md'), 'TODO: wire up auth\n');

// Merge the feature branch back so the log shows a merge node.
git(['merge', '--no-ff', '-q', '--no-edit', 'feature/login']);

console.log(`Sample repo ready at ${sampleDir}`);
console.log(`  branches: ${base}, feature/login`);
console.log('  stash:    1 entry');
console.log('  uncommitted: TODO.md staged');
