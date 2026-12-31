'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { runGit } = require('./cli');
const { t } = require('../i18n');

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
    runGit(repo.root, ['diff', '--name-status', '--find-renames', base, ...scope], { allowNonZero: true }),
    runGit(repo.root, ['ls-files', '--others', '--exclude-standard', ...scope], { allowNonZero: true }),
    runGit(repo.root, ['diff', '--cached', '--name-status', '--diff-filter=A', base, ...scope], { allowNonZero: true }),
  ]);
  const modified = tracked.stdout.split(/\r?\n/).filter(Boolean).map((line) => {
    const parts = line.split('\t');
    const status = parts[0][0];
    const paths = parts.slice(1);
    if (status === 'R' || status === 'C') {
      return { status, path: paths[1] || paths[0], oldPath: paths[0] };
    }
    return { status, path: paths[paths.length - 1] };
  });
  const untrackedFiles = untracked.stdout.split(/\r?\n/).filter(Boolean);
  const addedFiles = stagedNew.stdout.split(/\r?\n/).filter(Boolean).map((line) => line.split('\t').pop());
  const deleted = modified.filter((f) => f.status === 'D');
  const renamed = modified.filter((f) => f.status === 'R' || f.status === 'C');
  const changed = modified.filter((f) => f.status !== 'D' && f.status !== 'R' && f.status !== 'C');
  const addedFromDiff = modified.filter((f) => f.status === 'A').map((f) => f.path);
  const stagedNewFiles = [...new Set([...addedFromDiff, ...addedFiles])];
  return {
    modified,
    changed,
    deleted,
    renamed,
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
    // Every path is restored on its own: `git checkout` is atomic, so a
    // single path that does not exist in HEAD would cancel the whole command.
    for (const change of changes.changed) {
      if (change.status === 'A') continue;
      await runGit(repo.root, ['checkout', 'HEAD', '--', change.path], { allowNonZero: true });
    }
    // Renames and copies are restored by putting the original path back and
    // dropping the new path from the index and the work tree.
    for (const change of changes.renamed) {
      if (change.oldPath) {
        await runGit(repo.root, ['checkout', 'HEAD', '--', change.oldPath], { allowNonZero: true });
      }
      await runGit(repo.root, ['rm', '-f', '--quiet', '--', change.path], { allowNonZero: true });
      fs.rmSync(path.join(repo.root, change.path), { force: true });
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
  const failures = [];
  for (const block of splitPatchBlocks(patch)) {
    if (!block.text.trim()) continue;
    // A `deleted file mode` block records a deletion, so restoring the file
    // means applying that block in reverse.
    const args = block.deleted
      ? ['apply', '--reverse', '--whitespace=nowarn', '-']
      : ['apply', '--3way', '--whitespace=nowarn', '-'];
    let applied = await runGit(repo.root, args, { stdin: block.text, allowNonZero: true });
    if (applied.code !== 0 && !block.deleted) {
      applied = await runGit(repo.root, ['apply', '--whitespace=nowarn', '-'], { stdin: block.text, allowNonZero: true });
    }
    if (applied.code !== 0) {
      failures.push(`${block.path || '?'}: ${(applied.stderr || applied.stdout || '').trim()}`);
    }
  }
  if (failures.length) {
    throw new Error(t('shelfApplyFailed', { name: entry.name || entry.id, details: failures.join('; ') }));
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
      current = { path: parseDiffHeaderPath(line), text: line, deleted: false };
      continue;
    }
    if (!current) continue;
    current.text += line;
    if (line.startsWith('deleted file mode')) current.deleted = true;
    if (line.startsWith('+++ ')) current.path = parseFilePath(line) || current.path;
    else if (line.startsWith('--- ') && !current.path) current.path = parseFilePath(line);
  }
  if (current) blocks.push(current);
  return blocks;
}

/**
 * Extract the affected path from a diff header line.
 * Paths with spaces are ambiguous in the `diff --git a/x b/x` header, so the
 * `--- a/x` / `+++ b/x` lines are preferred when they are available.
 */
function parseDiffHeaderPath(line) {
  const text = String(line || '').replace(/\r?\n$/, '');
  if (text.startsWith('diff --git ')) {
    const rest = text.slice('diff --git '.length);
    const idx = rest.lastIndexOf(' b/');
    if (idx > 0) return rest.slice(idx + 3);
    return '';
  }
  return parseFilePath(text);
}

function parseFilePath(line) {
  const text = String(line || '').replace(/\r?\n$/, '');
  const plus = text.match(/^\+\+\+ (?:b\/)?(.+)$/);
  if (plus && plus[1] !== '/dev/null') return cleanPath(plus[1]);
  const minus = text.match(/^--- (?:a\/)?(.+)$/);
  if (minus && minus[1] !== '/dev/null') return cleanPath(minus[1]);
  return '';
}

/** Git appends a tab (and an optional timestamp) to the --- / +++ lines. */
function cleanPath(value) {
  return String(value).split('\t')[0].trim();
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
  for (const block of splitPatchBlocks(patch)) {
    const entry = { path: block.path, status: 'M' };
    if (/^new file mode/m.test(block.text)) entry.status = 'A';
    else if (/^deleted file mode/m.test(block.text)) entry.status = 'D';
    else if (/^rename from /m.test(block.text)) entry.status = 'R';
    out.push(entry);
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
  const kept = splitPatchBlocks(patch).filter((block) => {
    const path = String(block.path || '').replace(/^b\//, '').replace(/^a\//, '');
    return path === wanted || path === `a/${wanted}` || path === `b/${wanted}`;
  }).map((block) => block.text);
  return kept.join('');
}

module.exports = { shelfDir, readEntries, writeEntries, listChanges, shelve, unshelve, drop, files, filterPatchByFile, EMPTY_TREE_SHA };
