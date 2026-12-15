'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { runGit } = require('./cli');

function shelfDir(repo) {
  return path.join(repo.gitDir || path.join(repo.root, '.git'), 'idea-shelf');
}

function readEntries(repo) {
  const file = path.join(shelfDir(repo), 'shelf.json');
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      console.warn(`[IDEA Git] shelf metadata unreadable at ${file}: ${err.message}`);
    }
    return [];
  }
}

function writeEntries(repo, entries) {
  fs.mkdirSync(shelfDir(repo), { recursive: true });
  fs.writeFileSync(path.join(shelfDir(repo), 'shelf.json'), JSON.stringify(entries, null, 2));
}

async function listChanges(repo, paths = []) {
  const scope = paths.length ? ['--', ...paths] : [];
  const [tracked, untracked, stagedNew] = await Promise.all([
    runGit(repo.root, ['diff', '--name-status', 'HEAD', ...scope], { allowNonZero: true }),
    runGit(repo.root, ['ls-files', '--others', '--exclude-standard', ...scope], { allowNonZero: true }),
    runGit(repo.root, ['diff', '--cached', '--name-status', '--diff-filter=A', ...scope], { allowNonZero: true }),
  ]);
  const modified = tracked.stdout.split(/\r?\n/).filter(Boolean).map((line) => {
    const [status, ...rest] = line.split('\t');
    return { status: status[0], path: rest[rest.length - 1] };
  });
  const untrackedFiles = untracked.stdout.split(/\r?\n/).filter(Boolean);
  const addedFiles = stagedNew.stdout.split(/\r?\n/).filter(Boolean).map((line) => line.split('\t').pop());
  return { modified, untracked: untrackedFiles, stagedNew: addedFiles };
}

/**
 * Shelve changes into a named patch stored under `.git/idea-shelf/`.
 * Untracked files are pulled into the diff with `git add -N` so the patch uses
 * standard `a/` `b/` headers, and their original untracked state is restored.
 */
async function shelve(repo, name, paths = [], remove = true, options = {}) {
  const changes = await listChanges(repo, paths);
  const affected = [...new Set([...changes.modified.map((f) => f.path), ...changes.untracked, ...changes.stagedNew])];
  if (!affected.length) {
    throw new Error('No local changes to shelve.');
  }
  if (!paths.length) {
    const confirm = options.confirm;
    if (typeof confirm !== 'function') {
      throw new Error('Shelving the whole working tree requires an explicit confirmation callback.');
    }
    const ok = await confirm(affected);
    if (!ok) return null;
  }

  const id = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const patchName = `${id}.patch`;
  fs.mkdirSync(shelfDir(repo), { recursive: true });

  const intentAdded = [];
  for (const rel of changes.untracked) {
    const absolute = path.join(repo.root, rel);
    let isFile = false;
    try { isFile = fs.statSync(absolute).isFile(); } catch { isFile = false; }
    if (!isFile) continue;
    await runGit(repo.root, ['add', '-N', '--', rel]);
    intentAdded.push(rel);
  }

  const diffArgs = ['diff', '--binary', 'HEAD'];
  if (paths.length) diffArgs.push('--', ...paths);
  const diff = await runGit(repo.root, diffArgs);
  fs.writeFileSync(path.join(shelfDir(repo), patchName), diff.stdout);

  for (const rel of intentAdded) {
    await runGit(repo.root, ['reset', '-q', '--', rel], { allowNonZero: true });
  }

  const entries = readEntries(repo);
  const entry = {
    id,
    name: name || `Shelved changes ${entries.length + 1}`,
    patchName,
    paths: affected,
    createdAt: new Date().toISOString(),
  };
  entries.unshift(entry);
  writeEntries(repo, entries);

  if (remove) {
    const headFiles = changes.modified.filter((f) => f.status !== 'A').map((f) => f.path);
    const stagedNew = changes.stagedNew;
    const modifiedTracked = changes.modified.filter((f) => f.status !== 'A').map((f) => f.path);
    if (modifiedTracked.length) {
      await runGit(repo.root, ['checkout', 'HEAD', '--', ...modifiedTracked], { allowNonZero: true });
    }
    for (const rel of stagedNew) {
      await runGit(repo.root, ['rm', '-f', '--cached', '--', rel], { allowNonZero: true });
      fs.rmSync(path.join(repo.root, rel), { force: true });
    }
    for (const rel of changes.untracked) {
      fs.rmSync(path.join(repo.root, rel), { force: true });
    }
    void headFiles;
  }
  await repo.refresh({ skipRefs: true, skipStashes: true });
  return entry;
}

async function unshelve(repo, id, remove = false) {
  const entry = readEntries(repo).find((x) => x.id === id);
  if (!entry) throw new Error('Shelf entry not found');
  await runGit(repo.root, ['apply', '--3way', '--whitespace=nowarn', path.join(shelfDir(repo), entry.patchName)]);
  if (remove) drop(repo, id);
  await repo.refresh({ skipRefs: true, skipStashes: true });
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
  const patchFile = path.join(shelfDir(repo), entry.patchName);
  let patch = '';
  try { patch = fs.readFileSync(patchFile, 'utf8'); } catch { return []; }
  const out = [];
  let current = null;
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      const match = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      current = match ? { path: match[2], status: 'M' } : null;
      if (current) out.push(current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith('new file mode')) current.status = 'A';
    else if (line.startsWith('deleted file mode')) current.status = 'D';
    else if (line.startsWith('rename from ')) current.status = 'R';
  }
  return out;
}

module.exports = { shelfDir, readEntries, writeEntries, listChanges, shelve, unshelve, drop, files };
