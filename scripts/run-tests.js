'use strict';

// Cross-platform test runner.
//
// `node --test test/*.test.js` only works where the shell expands the glob:
// cmd.exe and PowerShell pass the pattern through unchanged, and handing a
// bare directory to `node --test` (Node 22) does not pick the files up either.
// The test files are therefore discovered here and passed as explicit, sorted
// paths, which every shell and every supported Node version understands.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const testDir = path.join(root, 'test');
const options = new Set(process.argv.slice(2));

function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit' });
  if (result.error) {
    console.error(result.error.message);
    return 1;
  }
  return result.status === null ? 1 : result.status;
}

function testFiles() {
  return fs
    .readdirSync(testDir)
    .filter((name) => name.endsWith('.test.js'))
    .sort()
    .map((name) => path.join('test', name));
}

const buildStatus = run(process.execPath, [path.join('scripts', 'build.js')]);
if (buildStatus !== 0) process.exit(buildStatus);

const files = testFiles();
if (!files.length) {
  console.error(`No test/*.test.js files found in ${testDir}`);
  process.exit(1);
}

const nodeArgs = [];
if (options.has('--no-symlinks')) nodeArgs.push('--require', './scripts/no-symlinks.js');
nodeArgs.push('--test', ...files);

process.exit(run(process.execPath, nodeArgs));
