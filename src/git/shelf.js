'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { runGit } = require('./cli');

const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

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
  const head = await runGit(repo.root, ['rev-parse', '--verify', 'HEAD'], { allowNonZero: true });
  const base = head.code === 0 && head.stdout.trim() ? 'HEAD' : EMPTY_TREE_SHA;
  const [tracked, untracked, stagedNew] = await Promise.all([
    runGit(repo.root, ['diff', '--name-status', base, ...scope], { allowNonZero: true }),
    runGit(repo.root, ['ls-files', '--others', '--exclude-standard', ...scope], { allowNonZero: true }),
    runGit(repo.root, ['diff', '--cached', '--name-status', '--diff-filter=A', base, ...scope], { allowNonZero: true }),
  ]);
  const modified = tracked.stdout.split(/\r?\n/).filter(Boolean).map((line) => {
    const [status, ...rest] = line.split('\t');
    return { status: status[0], path: rest[rest.length - 1] };
  });
  const untrackedFiles = untracked.stdout.split(/\r?\n/).filter(Boolean);
  const addedFiles = stagedNew.stdout.split(/\r?\n/).filter(Boolean).map((line) => line.split('\t').pop());
  const deleted = modified.filter((f) => f.status === 'D');
  const changed = modified.filter((f) => f.status !== 'D');
  const addedFromDiff = modified.filter((f) => f.status === 'A').map((f) => f.path);
  const stagedNewFiles = [...new Set([...addedFromDiff, ...addedFiles])];
  return {
    modified,
    changed,
    deleted,
    untracked: untrackedFiles,
    stagedNew: stagedNewFiles,
  };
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

  const head = await runGit(repo.root, ['rev-parse', '--verify', 'HEAD'], { allowNonZero: true });
  const base = head.code === 0 && head.stdout.trim() ? 'HEAD' : EMPTY_TREE_SHA;
  const diffArgs = ['diff', '--binary', base];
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
    const stagedNew = changes.stagedNew;
    const modifiedTracked = changes.changed.filter((f) => f.status !== 'A').map((f) => f.path);
    if (modifiedTracked.length) {
      await runGit(repo.root, ['checkout', 'HEAD', '--', ...modifiedTracked], { allowNonZero: true });
    }
    // Deleted files must stay deleted: restoring them would silently undo the
    // user's deletion, so the work tree keeps the file missing.
    const deletedFiles = changes.deleted.map((f) => f.path);
    for (const rel of deletedFiles) {
      fs.rmSync(path.join(repo.root, rel), { force: true });
    }
    for (const rel of stagedNew) {
      await runGit(repo.root, ['rm', '-f', '--cached', '--', rel], { allowNonZero: true });
      fs.rmSync(path.join(repo.root, rel), { force: true });
    }
    for (const rel of changes.untracked) {
      fs.rmSync(path.join(repo.root, rel), { force: true });
    }
  }
  await repo.refresh({ skipRefs: true, skipStashes: true });
  return entry;
}

async function unshelve(repo, id, remove = false) {
  const entry = readEntries(repo).find((x) => x.id === id);
  if (!entry) throw new Error('Shelf entry not found');
  const patchPath = path.join(shelfDir(repo), entry.patchName);
  let patch = '';
  try { patch = fs.readFileSync(patchPath, 'utf8'); } catch { patch = ''; }
  // A deleted file is already missing from the work tree, so its patch block
  // is already applied; applying it again would fail.
  const applicable = splitPatchBlocks(patch).filter((block) => {
    if (!block.deleted) return true;
    return fs.existsSync(path.join(repo.root, block.path));
  }).map((block) => block.text).join('');
  if (!applicable.trim()) {
    if (remove) drop(repo, id);
    await repo.refresh({ skipRefs: true, skipStashes: true });
    return;
  }
  // `--3way` needs the path to be present in the index; fall back to a plain
  // apply so patches for deleted or newly added files can be restored.
  let applied = await runGit(repo.root, ['apply', '--3way', '--whitespace=nowarn', '-'], { stdin: applicable, allowNonZero: true });
  if (applied.code !== 0) {
    applied = await runGit(repo.root, ['apply', '--whitespace=nowarn', '-'], { stdin: applicable, allowNonZero: true });
  }
  if (applied.code !== 0) {
    throw new Error(`无法应用搁置补丁 ${entry.name || entry.id}：${(applied.stderr || applied.stdout || '').trim()}`);
  }
  if (remove) drop(repo, id);
  await repo.refresh({ skipRefs: true, skipStashes: true });
}

function splitPatchBlocks(patch) {
  const blocks = [];
  let current = null;
  for (const line of String(patch || '').split(/(?<=\n)/)) {
    if (line.startsWith('diff --git ')) {
      if (current) blocks.push(current);
      const match = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      current = { path: match ? match[2] : '', text: line, deleted: false };
      continue;
    }
    if (!current) continue;
    current.text += line;
    if (line.startsWith('deleted file mode')) current.deleted = true;
  }
  if (current) blocks.push(current);
  return blocks;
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

/**
 * Keep only the hunks of `patch` that belong to `filePath`.
 * Used by the shelf file diff view so a single file shows only its own hunks.
 */
function filterPatchByFile(patch, filePath) {
  if (!filePath) return patch;
  const wanted = String(filePath).replace(/\\/g, '/').replace(/^\.\//, '');
  const blocks = String(patch || '').split(/(?=^diff --git )/m);
  const kept = blocks.filter((block) => {
    if (!block.startsWith('diff --git ')) return false;
    const match = block.match(/^diff --git a\/(.+?) b\/(.+)$/m);
    if (!match) return false;
    const bPath = match[2].replace(/^b\//, '');
    const aPath = match[1].replace(/^a\//, '');
    return bPath === wanted || aPath === wanted || bPath === `a/${wanted}` || aPath === `a/${wanted}`;
  });
  return kept.join('');
}

module.exports = { shelfDir, readEntries, writeEntries, listChanges, shelve, unshelve, drop, files, filterPatchByFile, EMPTY_TREE_SHA };
