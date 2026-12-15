'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { runGit } = require('./cli');
const { parseNameStatus } = require('./parsers');

function shelfDir(repo) {
  return path.join(repo.gitDir || path.join(repo.root, '.git'), 'idea-shelf');
}

function readEntries(repo) {
  const file = path.join(shelfDir(repo), 'shelf.json');
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return []; }
}

function writeEntries(repo, entries) {
  fs.mkdirSync(shelfDir(repo), { recursive: true });
  fs.writeFileSync(path.join(shelfDir(repo), 'shelf.json'), JSON.stringify(entries, null, 2));
}

async function shelve(repo, name, paths = [], remove = true) {
  const id = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const patchName = `${id}.patch`;
  fs.mkdirSync(shelfDir(repo), { recursive: true });
  const args = ['diff', '--binary', 'HEAD'];
  if (paths.length) args.push('--', ...paths);
  const diff = await runGit(repo.root, args);
  const untracked = await runGit(repo.root, ['ls-files', '--others', '--exclude-standard', ...(paths.length ? ['--', ...paths] : [])]);
  const extra = [];
  for (const rel of untracked.stdout.split(/\r?\n/).filter(Boolean)) {
    const absolute = path.join(repo.root, rel);
    if (!fs.statSync(absolute).isFile()) continue;
    const result = await runGit(repo.root, ['diff', '--no-index', '--binary', '/dev/null', absolute], { allowNonZero: true });
    extra.push(result.stdout.split(absolute).join(`b/${rel}`));
  }
  fs.writeFileSync(path.join(shelfDir(repo), patchName), diff.stdout + extra.join('\n'));
  const entries = readEntries(repo);
  const entry = { id, name: name || `Shelved changes ${entries.length + 1}`, patchName, paths, createdAt: new Date().toISOString() };
  entries.unshift(entry);
  writeEntries(repo, entries);
  if (remove) {
    if (paths.length) await runGit(repo.root, ['checkout', 'HEAD', '--', ...paths], { allowNonZero: true });
    else await runGit(repo.root, ['reset', '--hard', 'HEAD']);
    for (const rel of untracked.stdout.split(/\r?\n/).filter(Boolean)) fs.rmSync(path.join(repo.root, rel), { force: true });
  }
  return entry;
}

async function unshelve(repo, id, remove = false) {
  const entry = readEntries(repo).find((x) => x.id === id);
  if (!entry) throw new Error('Shelf entry not found');
  await runGit(repo.root, ['apply', '--3way', '--whitespace=nowarn', path.join(shelfDir(repo), entry.patchName)]);
  if (remove) drop(repo, id);
  await repo.refresh();
}

function drop(repo, id) {
  const entries = readEntries(repo);
  const entry = entries.find((x) => x.id === id);
  if (entry) fs.rmSync(path.join(shelfDir(repo), entry.patchName), { force: true });
  writeEntries(repo, entries.filter((x) => x.id !== id));
}

async function files(repo, id) {
  const entry = readEntries(repo).find((x) => x.id === id);
  if (!entry) return [];
  const result = await runGit(repo.root, ['apply', '--numstat', path.join(shelfDir(repo), entry.patchName)], { allowNonZero: true });
  return result.stdout.split(/\r?\n/).filter(Boolean).map((line) => {
    const [added, removed, file] = line.split('\t');
    return { path: file, status: added !== '0' && removed === '0' ? 'A' : removed !== '0' && added === '0' ? 'D' : 'M' };
  });
}

module.exports = { shelfDir, readEntries, shelve, unshelve, drop, files };
