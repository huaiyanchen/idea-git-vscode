'use strict';

const fs = require('fs');
const path = require('path');
const { runGit } = require('./cli');
const { runScriptedRebase } = require('./rebaseTodo');
const { buildPatchFromSelectedHunks } = require('./parsers');
const { normalizeRel, getConfig } = require('../util');
const { t } = require('../i18n');

/* ──────────────────────── Staging & Working Tree ──────────────────────── */

async function stageFiles(repo, relPaths) {
  if (!relPaths.length) return;
  await runGit(repo.root, ['add', '--', ...relPaths.map(normalizeRel)]);
  await repo.refresh({ skipRefs: true, skipStashes: true });
}

async function unstageFiles(repo, relPaths) {
  if (!relPaths.length) return;
  if (repo.state.headOid) {
    await runGit(repo.root, ['reset', 'HEAD', '--', ...relPaths.map(normalizeRel)]);
  } else {
    await runGit(repo.root, ['rm', '--cached', '--', ...relPaths.map(normalizeRel)]);
  }
  await repo.refresh({ skipRefs: true, skipStashes: true });
}

async function discardFiles(repo, entries) {
  const tracked = [];
  const untracked = [];
  for (const e of entries) {
    const p = typeof e === 'string' ? e : e.path;
    if (typeof e === 'object' && e.untracked) untracked.push(p);
    else tracked.push(p);
  }
  if (tracked.length) {
    await runGit(repo.root, ['checkout', 'HEAD', '--', ...tracked.map(normalizeRel)], { allowNonZero: true });
    // Fallback for newly added staged files that don't exist in HEAD
    for (const p of tracked) {
      const check = await runGit(repo.root, ['ls-files', '--error-unmatch', '--', normalizeRel(p)], { allowNonZero: true });
      if (check.code === 0) {
        const inHead = await runGit(repo.root, ['cat-file', '-e', `HEAD:${normalizeRel(p)}`], { allowNonZero: true });
        if (inHead.code !== 0) {
          await runGit(repo.root, ['rm', '-f', '--', normalizeRel(p)], { allowNonZero: true });
        }
      }
    }
  }
  for (const p of untracked) {
    const abs = path.join(repo.root, p);
    if (fs.existsSync(abs)) fs.rmSync(abs, { recursive: true, force: true });
  }
  await repo.refresh({ skipRefs: true, skipStashes: true });
}

async function addToGitignore(repo, relPaths) {
  const ignoreFile = path.join(repo.root, '.gitignore');
  const existing = fs.existsSync(ignoreFile) ? fs.readFileSync(ignoreFile, 'utf8') : '';
  const lines = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
  const toAdd = relPaths.map(normalizeRel).filter((p) => !lines.has(p));
  if (!toAdd.length) return;
  const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
  fs.writeFileSync(ignoreFile, existing + prefix + toAdd.join('\n') + '\n', 'utf8');
  await repo.refresh({ skipRefs: true, skipStashes: true });
}

async function revertCommitFile(repo, sha, relPath) {
  const clean = normalizeRel(relPath);
  const parentsRes = await runGit(repo.root, ['rev-list', '--parents', '-n', '1', sha], { allowNonZero: true });
  const parents = parentsRes.stdout.trim().split(/\s+/).slice(1);
  let diff;
  if (parents.length > 1) {
    diff = await runGit(repo.root, ['diff', `${sha}^1`, sha, '--', clean], { allowNonZero: true });
  } else {
    diff = await runGit(repo.root, ['show', '--format=', sha, '--', clean], { allowNonZero: true });
  }
  if (diff.code !== 0 || !diff.stdout.trim()) {
    throw new Error(t('revertFileNotTouched', { file: clean }));
  }
  const applied = await runGit(repo.root, ['apply', '--reverse', '--whitespace=nowarn', '-'], { stdin: diff.stdout, allowNonZero: true });
  if (applied.code !== 0) {
    throw new Error(t('revertFileChangedLater', { file: clean }));
  }
  await repo.refresh({ skipRefs: true, skipStashes: true });
}

/* ──────────────────────── Commit, Amend, Partial Commit, Undo ──────────────────────── */

async function commitChangelist(repo, { message, files, amend = false, amendTargetSha = null, noVerify = false, signoff = false, author = '' }) {
  const cleanFiles = (files || []).map(normalizeRel);
  // Stage any newly created untracked files that were checked in the changelist (verified live via git)
  if (cleanFiles.length) {
    const untrRes = await runGit(repo.root, ['ls-files', '--others', '--exclude-standard', '--', ...cleanFiles], { allowNonZero: true });
    const untrackedToAdd = untrRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (untrackedToAdd.length) {
      await runGit(repo.root, ['add', '--', ...untrackedToAdd]);
    }
  }

  // IDEA 2026.1 feature: Amend an earlier (non-HEAD) commit via fixup + autosquash
  if (amend && amendTargetSha && amendTargetSha !== repo.state.headOid) {
    const fixArgs = ['commit', `--fixup=${amendTargetSha}`];
    if (noVerify) fixArgs.push('--no-verify');
    if (cleanFiles.length) fixArgs.push('--only', '--', ...cleanFiles);
    await runGit(repo.root, fixArgs);
    await runGit(repo.root, ['rebase', '-i', '--autosquash', '--autostash', `${amendTargetSha}~1`], {
      env: { GIT_SEQUENCE_EDITOR: 'true', GIT_EDITOR: 'true' },
    });
    await repo.refresh();
    return;
  }

  const args = ['commit', '-m', message];
  if (amend) args.push('--amend');
  if (noVerify) args.push('--no-verify');
  if (signoff) args.push('--signoff');
  if (author && author.trim()) args.push(`--author=${author.trim()}`);
  if (cleanFiles.length) {
    args.push('--only', '--', ...cleanFiles);
  }
  await runGit(repo.root, args);
  await repo.refresh();
}

async function commitStaged(repo, { message, amend = false, noVerify = false, signoff = false, author = '' }) {
  const args = ['commit', '-m', message];
  if (amend) args.push('--amend');
  if (noVerify) args.push('--no-verify');
  if (signoff) args.push('--signoff');
  if (author && author.trim()) args.push(`--author=${author.trim()}`);
  await runGit(repo.root, args);
  await repo.refresh();
}

/**
 * IDEA Partial / Chunk Commit:
 * Stage only the selected hunks of a file via `git apply --cached`, commit them,
 * and leave the remaining unselected hunks untouched in the working tree!
 */
async function commitPartialHunks(repo, relPath, parsedDiff, selectedIndices, message, opts = {}) {
  const patch = buildPatchFromSelectedHunks(parsedDiff, selectedIndices);
  if (!patch) throw new Error(t('hunkNoneSelected'));
  // Ensure clean index for this file first
  if (repo.state.headOid) {
    await runGit(repo.root, ['reset', 'HEAD', '--', normalizeRel(relPath)], { allowNonZero: true });
  }
  await runGit(repo.root, ['apply', '--cached', '--unidiff-zero', '-'], { stdin: patch });
  const args = ['commit', '-m', message];
  if (opts.noVerify) args.push('--no-verify');
  if (opts.signoff) args.push('--signoff');
  await runGit(repo.root, args);
  await repo.refresh();
}

/**
 * IDEA Undo Commit:
 * Soft-resets HEAD~1 so all committed changes return to the active changelist,
 * and returns the original commit message so the UI can prefill the Commit box.
 */
async function undoLastCommit(repo, sha = 'HEAD') {
  const body = await repo.getCommitBody(sha);
  const parentsRes = await runGit(repo.root, ['rev-list', '--parents', '-n', '1', sha]);
  const tokens = parentsRes.stdout.trim().split(/\s+/);
  if (tokens.length < 2) {
    throw new Error(t('undoCommitRoot'));
  }
  await runGit(repo.root, ['reset', '--soft', `${sha}^`]);
  await repo.refresh();
  return body;
}

/* ──────────────────────── History Editing (IDEA Git Log) ──────────────────────── */

async function rewordCommit(repo, sha, newMessage) {
  if (sha === repo.state.headOid) {
    await runGit(repo.root, ['commit', '--amend', '--only', '-m', newMessage]);
    await repo.refresh();
    return;
  }
  const listRes = await runGit(repo.root, ['rev-list', '--reverse', `${sha}~1..HEAD`], { allowNonZero: true });
  const isRoot = listRes.code !== 0;
  const shas = (isRoot ? (await runGit(repo.root, ['rev-list', '--reverse', 'HEAD'])).stdout : listRes.stdout)
    .trim().split('\n').filter(Boolean);
  const plan = shas.map((s) => `${s === sha ? 'reword' : 'pick'} ${s}`);
  await runScriptedRebase(repo.root, isRoot ? '--root' : `${sha}~1`, plan, {
    commitMessage: newMessage,
    autostash: true,
  });
  await repo.refresh();
}

async function dropCommit(repo, sha) {
  const listRes = await runGit(repo.root, ['rev-list', '--reverse', `${sha}~1..HEAD`], { allowNonZero: true });
  const isRoot = listRes.code !== 0;
  const shas = (isRoot ? (await runGit(repo.root, ['rev-list', '--reverse', 'HEAD'])).stdout : listRes.stdout)
    .trim().split('\n').filter(Boolean);
  const plan = shas.map((s) => `${s === sha ? 'drop' : 'pick'} ${s}`);
  await runScriptedRebase(repo.root, isRoot ? '--root' : `${sha}~1`, plan, { autostash: true });
  await repo.refresh();
}

async function squashCommits(repo, orderedShasOldestFirst, combinedMessage) {
  if (orderedShasOldestFirst.length < 2) throw new Error(t('squashNeedTwo'));
  const oldest = orderedShasOldestFirst[0];
  const squashSet = new Set(orderedShasOldestFirst.slice(1));
  const listRes = await runGit(repo.root, ['rev-list', '--reverse', `${oldest}~1..HEAD`], { allowNonZero: true });
  const isRoot = listRes.code !== 0;
  const allShas = (isRoot ? (await runGit(repo.root, ['rev-list', '--reverse', 'HEAD'])).stdout : listRes.stdout)
    .trim().split('\n').filter(Boolean);
  const plan = allShas.map((s) => `${squashSet.has(s) ? 'squash' : 'pick'} ${s}`);
  await runScriptedRebase(repo.root, isRoot ? '--root' : `${oldest}~1`, plan, {
    commitMessage: combinedMessage,
    autostash: true,
  });
  await repo.refresh();
}

async function runInteractiveRebasePlan(repo, baseSha, entries, combinedMessage) {
  const isRoot = !baseSha || baseSha === '--root';
  const plan = entries.map((e) => `${e.action} ${e.sha}`);
  await runScriptedRebase(repo.root, isRoot ? '--root' : baseSha, plan, {
    commitMessage: combinedMessage,
    autostash: true,
  });
  await repo.refresh();
}

async function cherryPick(repo, shas, { noCommit = false } = {}) {
  const list = Array.isArray(shas) ? shas : [shas];
  const args = ['cherry-pick'];
  if (noCommit) args.push('--no-commit');
  args.push(...list);
  await runGit(repo.root, args);
  await repo.refresh();
}

/**
 * IDEA "Cherry-Pick Selected Changes": apply only specific file diffs from a commit into working tree.
 */
async function cherryPickFiles(repo, sha, relPaths) {
  const args = ['show', '--format=', sha, '--', ...relPaths.map(normalizeRel)];
  const diffRes = await runGit(repo.root, args);
  if (!diffRes.stdout.trim()) throw new Error(t('cherryPickFilesNoPatch'));
  await runGit(repo.root, ['apply', '--3way', '-'], { stdin: diffRes.stdout });
  await repo.refresh({ skipRefs: true, skipStashes: true });
}

async function revertCommit(repo, sha, { noCommit = false } = {}) {
  const args = ['revert'];
  if (noCommit) args.push('--no-commit');
  else args.push('--no-edit');
  args.push(sha);
  await runGit(repo.root, args);
  await repo.refresh();
}

async function resetBranch(repo, sha, mode = 'mixed') {
  const valid = new Set(['soft', 'mixed', 'keep', 'hard']);
  if (!valid.has(mode)) throw new Error(t('resetUnknownMode', { mode }));
  await runGit(repo.root, ['reset', `--${mode}`, sha]);
  await repo.refresh();
}

/* ──────────────────────── Branches, Smart Checkout, Merge, Rebase ──────────────────────── */

async function checkoutRef(repo, refName, { createLocalFromRemote = false } = {}) {
  if (createLocalFromRemote && refName.includes('/')) {
    const localName = refName.slice(refName.indexOf('/') + 1);
    // If local branch already exists, switch to it; else create tracking branch
    const exists = await runGit(repo.root, ['show-ref', '--verify', `refs/heads/${localName}`], { allowNonZero: true });
    if (exists.code === 0) {
      await runGit(repo.root, ['checkout', localName]);
    } else {
      await runGit(repo.root, ['checkout', '-b', localName, '--track', refName]);
    }
  } else {
    await runGit(repo.root, ['checkout', refName]);
  }
  await repo.refresh();
}

/**
 * IDEA Smart Checkout: stash local changes → checkout target → stash pop.
 */
async function smartCheckout(repo, refName, opts = {}) {
  const stashMsg = `IDEA Smart Checkout before switching to ${refName}`;
  const beforeStash = await runGit(repo.root, ['rev-parse', '--verify', '-q', 'refs/stash'], { allowNonZero: true });
  await runGit(repo.root, ['stash', 'push', '-u', '-m', stashMsg]);
  const afterStash = await runGit(repo.root, ['rev-parse', '--verify', '-q', 'refs/stash'], { allowNonZero: true });
  const didStash = afterStash.code === 0 && afterStash.stdout.trim() !== beforeStash.stdout.trim();

  try {
    await checkoutRef(repo, refName, opts);
  } catch (err) {
    // Restore stash only if we actually created one
    if (didStash) {
      await runGit(repo.root, ['stash', 'pop'], { allowNonZero: true });
    }
    throw err;
  }
  if (!didStash) {
    await repo.refresh();
    return { hadConflicts: false, message: '' };
  }
  const pop = await runGit(repo.root, ['stash', 'pop'], { allowNonZero: true });
  await repo.refresh();
  return { hadConflicts: pop.code !== 0, message: pop.stderr || pop.stdout };
}

async function checkoutAndRebaseOntoCurrent(repo, targetRef, isRemote = false) {
  const currentBranch = repo.state.branch;
  await checkoutRef(repo, targetRef, { createLocalFromRemote: isRemote });
  await runGit(repo.root, ['rebase', currentBranch]);
  await repo.refresh();
}

async function createBranch(repo, name, startPoint, checkout = true) {
  const args = checkout ? ['checkout', '-b', name] : ['branch', name];
  if (startPoint) args.push(startPoint);
  await runGit(repo.root, args);
  await repo.refresh();
}

async function deleteBranch(repo, name, force = false) {
  await runGit(repo.root, ['branch', force ? '-D' : '-d', name]);
  await repo.refresh();
}

async function renameBranch(repo, oldName, newName) {
  await runGit(repo.root, ['branch', '-m', oldName, newName]);
  await repo.refresh();
}

async function mergeBranch(repo, refName, opts = {}) {
  const args = ['merge'];
  if (opts.noFf) args.push('--no-ff');
  if (opts.ffOnly) args.push('--ff-only');
  if (opts.squash) args.push('--squash');
  if (opts.noCommit) args.push('--no-commit');
  if (opts.message) args.push('-m', opts.message);
  args.push(refName);
  await runGit(repo.root, args);
  await repo.refresh();
}

async function rebaseBranch(repo, ontoRef, opts = {}) {
  const args = ['rebase'];
  if (opts.autostash) args.push('--autostash');
  if (opts.rebaseMerges) args.push('--rebase-merges');
  args.push(ontoRef);
  await runGit(repo.root, args);
  await repo.refresh();
}

async function updateBranchFastForward(repo, branchName) {
  if (branchName === repo.state.branch) {
    await runGit(repo.root, ['pull', '--ff-only']);
  } else {
    const refObj = repo.state.refs.local.find((b) => b.name === branchName);
    if (!refObj || !refObj.upstream) throw new Error(t('branchNoUpstream', { branch: branchName }));
    const slash = refObj.upstream.indexOf('/');
    if (slash <= 0) throw new Error(t('branchUpstreamNotRemote', { branch: branchName, upstream: refObj.upstream }));
    const remote = refObj.upstream.slice(0, slash);
    const remoteBranch = refObj.upstream.slice(slash + 1);
    await runGit(repo.root, ['fetch', remote, `${remoteBranch}:${branchName}`]);
  }
  await repo.refresh();
}

async function setUpstream(repo, branchName, upstreamRef) {
  await runGit(repo.root, ['branch', `--set-upstream-to=${upstreamRef}`, branchName]);
  await repo.refresh();
}

async function getFileFromBranch(repo, refName, relPath) {
  await runGit(repo.root, ['checkout', refName, '--', normalizeRel(relPath)]);
  await repo.refresh({ skipRefs: true, skipStashes: true });
}

/* ──────────────────────── Sync: Fetch / Pull / Push / Tags ──────────────────────── */

async function fetchRepo(repo, { prune = getConfig('fetchPrune', true) } = {}) {
  const args = ['fetch', '--all'];
  if (prune) args.push('--prune');
  await runGit(repo.root, args);
  await repo.refresh();
}

async function pullRepo(repo, { rebase = false, autostash = true, remote = '', branch = '' } = {}) {
  const args = ['pull'];
  if (rebase) args.push('--rebase');
  if (autostash) args.push('--autostash');
  if (remote) args.push(remote);
  if (branch) args.push(branch);
  await runGit(repo.root, args);
  await repo.refresh();
}

async function pushRepo(repo, { forceWithLease = false, pushTags = false, targetSha = '', remote = '', branch = '', setUpstreamFlag = false } = {}) {
  const args = ['push'];
  if (forceWithLease) args.push('--force-with-lease');
  if (setUpstreamFlag) args.push('-u');
  if (pushTags === 'all') args.push('--tags');
  else if (pushTags === 'current') args.push('--follow-tags');

  const rem = remote || (repo.state.upstream ? repo.state.upstream.split('/')[0] : 'origin');
  const br = branch || repo.state.branch;

  if (targetSha) {
    args.push(rem, `${targetSha}:refs/heads/${br}`);
  } else if (setUpstreamFlag && br) {
    args.push(rem, br);
  }
  await runGit(repo.root, args);
  await repo.refresh();
}

async function createTag(repo, name, targetRef, message = '') {
  const args = message ? ['tag', '-a', name, '-m', message] : ['tag', name];
  if (targetRef) args.push(targetRef);
  await runGit(repo.root, args);
  await repo.refresh();
}

async function deleteTag(repo, name) {
  await runGit(repo.root, ['tag', '-d', name]);
  await repo.refresh();
}

/* ──────────────────────── Shelf (Stash) & Patches ──────────────────────── */

async function stashPush(repo, message = '', paths = []) {
  const args = ['stash', 'push', '-u'];
  if (message) args.push('-m', message);
  if (paths && paths.length) args.push('--', ...paths.map(normalizeRel));
  await runGit(repo.root, args);
  await repo.refresh();
}

async function stashApply(repo, stashRef, pop = false) {
  await runGit(repo.root, ['stash', pop ? 'pop' : 'apply', '--index', stashRef]);
  await repo.refresh();
}

async function stashDrop(repo, stashRef) {
  await runGit(repo.root, ['stash', 'drop', stashRef]);
  await repo.refresh();
}

async function createPatch(repo, outFilePath, { paths = [], stashRef = '' } = {}) {
  let res;
  if (stashRef) {
    res = await runGit(repo.root, ['stash', 'show', '-p', stashRef]);
  } else {
    const args = ['diff', 'HEAD'];
    if (paths.length) args.push('--', ...paths.map(normalizeRel));
    res = await runGit(repo.root, args);
  }
  fs.writeFileSync(outFilePath, res.stdout, 'utf8');
  return outFilePath;
}

async function applyPatch(repo, patchFilePath) {
  await runGit(repo.root, ['apply', '--3way', patchFilePath]);
  await repo.refresh({ skipRefs: true, skipStashes: true });
}

async function importPatchToShelf(repo, patchFilePath, name) {
  await runGit(repo.root, ['apply', '--3way', patchFilePath]);
  await stashPush(repo, name || `Patch: ${path.basename(patchFilePath)}`);
}

/* ──────────────────────── Remotes, Worktrees, Conflicts & In-Progress Ops ──────────────────────── */

async function addRemote(repo, name, url) {
  await runGit(repo.root, ['remote', 'add', name, url]);
  await repo.refresh();
}

async function setRemoteUrl(repo, name, url) {
  await runGit(repo.root, ['remote', 'set-url', name, url]);
  await repo.refresh();
}

async function removeRemote(repo, name) {
  await runGit(repo.root, ['remote', 'remove', name]);
  await repo.refresh();
}

async function addWorktree(repo, targetPath, branchName, createNew = false) {
  const args = ['worktree', 'add'];
  if (createNew) args.push('-b', branchName, targetPath);
  else args.push(targetPath, branchName);
  await runGit(repo.root, args);
  await repo.refresh();
}

async function removeWorktree(repo, targetPath, force = false) {
  const args = ['worktree', 'remove'];
  if (force) args.push('--force');
  args.push(targetPath);
  await runGit(repo.root, args);
  await repo.refresh();
}

async function conflictAccept(repo, relPath, side) {
  const flag = side === 'ours' ? '--ours' : '--theirs';
  await runGit(repo.root, ['checkout', flag, '--', normalizeRel(relPath)]);
  await runGit(repo.root, ['add', '--', normalizeRel(relPath)]);
  await repo.refresh({ skipRefs: true, skipStashes: true });
}

async function continueOperation(repo) {
  const op = repo.state.operation;
  if (op === 'rebase') await runGit(repo.root, ['rebase', '--continue'], { env: { GIT_EDITOR: 'true' } });
  else if (op === 'merge') await runGit(repo.root, ['commit', '--no-edit']);
  else if (op === 'cherry-pick') await runGit(repo.root, ['cherry-pick', '--continue'], { env: { GIT_EDITOR: 'true' } });
  else if (op === 'revert') await runGit(repo.root, ['revert', '--continue'], { env: { GIT_EDITOR: 'true' } });
  await repo.refresh();
}

async function skipOperation(repo) {
  const op = repo.state.operation;
  if (op === 'rebase') await runGit(repo.root, ['rebase', '--skip']);
  else if (op === 'cherry-pick') await runGit(repo.root, ['cherry-pick', '--skip']);
  else if (op === 'revert') await runGit(repo.root, ['revert', '--skip']);
  await repo.refresh();
}

async function abortOperation(repo) {
  const op = repo.state.operation;
  if (op === 'rebase') await runGit(repo.root, ['rebase', '--abort']);
  else if (op === 'merge') await runGit(repo.root, ['merge', '--abort']);
  else if (op === 'cherry-pick') await runGit(repo.root, ['cherry-pick', '--abort']);
  else if (op === 'revert') await runGit(repo.root, ['revert', '--abort']);
  await repo.refresh();
}

module.exports = {
  revertCommitFile,
  stageFiles,
  unstageFiles,
  discardFiles,
  addToGitignore,
  commitChangelist,
  commitStaged,
  commitPartialHunks,
  undoLastCommit,
  rewordCommit,
  dropCommit,
  squashCommits,
  runInteractiveRebasePlan,
  cherryPick,
  cherryPickFiles,
  revertCommit,
  resetBranch,
  checkoutRef,
  smartCheckout,
  checkoutAndRebaseOntoCurrent,
  createBranch,
  deleteBranch,
  renameBranch,
  mergeBranch,
  rebaseBranch,
  updateBranchFastForward,
  setUpstream,
  getFileFromBranch,
  fetchRepo,
  pullRepo,
  pushRepo,
  createTag,
  deleteTag,
  stashPush,
  stashApply,
  stashDrop,
  createPatch,
  applyPatch,
  importPatchToShelf,
  addRemote,
  setRemoteUrl,
  removeRemote,
  addWorktree,
  removeWorktree,
  conflictAccept,
  continueOperation,
  skipOperation,
  abortOperation,
};
