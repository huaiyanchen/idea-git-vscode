'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { runGit } = require('./cli');
const {
  LOG_SEP,
  parseStatusPorcelainV2,
  parseLogWithGraph,
  parseRefs,
  parseStashList,
  parseNameStatus,
  parseBlamePorcelain,
  parseUnifiedDiffHunks,
  parseWorktrees,
  parseRemotes,
} = require('./parsers');
const { getConfig, normalizeRel } = require('../util');

const LOG_FORMAT = '%x1e%H%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%cn%x1f%ce%x1f%cI%x1f%D%x1f%s';

/**
 * A revision that git cannot mistake for an option.
 *
 * Revision arguments are pushed to git as positional arguments, so a value
 * that starts with a dash could be parsed as an option and change what the
 * command does.
 */
function isSafeRevision(value) {
  const text = String(value == null ? '' : value).trim();
  if (!text) return false;
  if (text.startsWith('-')) return false;
  // Git rejects ASCII whitespace and control characters in reference names.
  return !/[ \t\n\r\v\f\x00-\x1f\x7f]/.test(text);
}

/** A revision range built from two safe revisions. */
function isSafeRange(value) {
  const text = String(value == null ? '' : value).trim();
  const parts = text.split('..');
  if (parts.length !== 2) return false;
  return parts.every((part) => isSafeRevision(part));
}

/** Parse the `git shortlog -sne` output into author entries. */
function parseShortlog(stdout) {
  const authors = [];
  for (const line of String(stdout || '').split('\n')) {
    if (!line.trim()) continue;
    const match = line.match(/^\s*(\d+)\s+(.*?)\s*<([^>]*)>\s*$/);
    if (!match) continue;
    const [, count, name, email] = match;
    authors.push({ name, email, count: Number(count) });
  }
  return authors;
}

/** Count the authors of a `git log` walk that prints name and email. */
function aggregateAuthors(stdout) {
  const counts = new Map();
  for (const line of String(stdout || '').split('\n')) {
    if (!line.trim()) continue;
    const [name, email] = line.split('\x1f');
    if (!name) continue;
    const key = `${name}\x1f${email || ''}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return Array.from(counts.entries()).map(([key, count]) => {
    const [name, email] = key.split('\x1f');
    return { name, email: email || '', count };
  });
}

function resolveGitDir(repoRoot) {
  const dotGit = path.join(repoRoot, '.git');
  try {
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) return dotGit;
    if (st.isFile()) {
      const txt = fs.readFileSync(dotGit, 'utf8').trim();
      const m = txt.match(/^gitdir:\s*(.+)$/i);
      if (m) return path.resolve(repoRoot, m[1].trim());
    }
  } catch {
    return null;
  }
  return null;
}

function detectOperation(gitDir) {
  if (!gitDir) return 'none';
  if (fs.existsSync(path.join(gitDir, 'rebase-merge')) || fs.existsSync(path.join(gitDir, 'rebase-apply'))) {
    return 'rebase';
  }
  if (fs.existsSync(path.join(gitDir, 'MERGE_HEAD'))) return 'merge';
  if (fs.existsSync(path.join(gitDir, 'CHERRY_PICK_HEAD'))) return 'cherry-pick';
  if (fs.existsSync(path.join(gitDir, 'REVERT_HEAD'))) return 'revert';
  if (fs.existsSync(path.join(gitDir, 'BISECT_LOG'))) return 'bisect';
  return 'none';
}

/** Stable signature of the parts of the state the UI reacts to. */
function stateSignature(state) {
  if (!state) return '';
  const entries = (state.entries || [])
    .map((e) => `${e.path}|${e.origPath || ''}|${e.status}|${e.x || ''}|${e.y || ''}|${e.untracked ? 1 : 0}|${e.ignored ? 1 : 0}|${e.conflicted ? 1 : 0}`)
    .sort()
    .join('\n');
  const refGroups = state.refs || {};
  const refList = Array.isArray(refGroups)
    ? refGroups.flatMap((group) => group.items || group)
    : [...(refGroups.local || []), ...(refGroups.remote || []), ...(refGroups.tags || [])];
  const refs = refList
    .map((r) => `${r.name}|${r.sha || r.oid || ''}|${r.upstream || ''}|${r.ahead || 0}|${r.behind || 0}|${r.gone ? 1 : 0}`)
    .sort()
    .join('\n');
  const stashes = (state.stashes || []).map((s) => `${s.ref}|${s.sha}|${s.date || ''}`).sort().join('\n');
  return [
    state.headOid || '',
    state.branch || '',
    state.upstream || '',
    state.ahead || 0,
    state.behind || 0,
    state.detached ? 1 : 0,
    state.operation || 'none',
    state.conflictedCount || 0,
    entries,
    refs,
    stashes,
  ].join('\u0001');
}

/**
 * Map ideaGit.branchSort to a git for-each-ref sort flag.
 * creatordate is used for the date-based modes: on branches it matches
 * committerdate, while annotated tags carry their tagger date instead of an
 * empty committerdate (which made every tag fall back to ascending refname
 * and show up oldest first).
 */
function refSortFlag(sortMode) {
  if (sortMode === 'refname') return '--sort=refname';
  return '--sort=-creatordate';
}

/** Put the current branch at the top of the local list (protectcurrentbranch). */
function pinCurrentBranch(local) {
  const current = local.find((r) => r.isCurrent);
  if (!current) return;
  local.splice(local.indexOf(current), 1);
  local.unshift(current);
}

class Repo extends EventEmitter {
  constructor(root) {
    super();
    this.root = root;
    this.name = path.basename(root);
    this.gitDir = resolveGitDir(root);
    this.disposed = false;

    this.state = {
      branch: '',
      headOid: '',
      upstream: '',
      ahead: 0,
      behind: 0,
      detached: false,
      operation: 'none',
      entries: [],
      refs: { local: [], remote: [], tags: [] },
      stashes: [],
      conflictedCount: 0,
    };

    // Single-flight + trailing refresh
    this._refreshing = null;
    this._pendingRefresh = false;
    this._pendingOpts = null;

    // Bounded immutable SHA caches
    this._commitFilesCache = new Map();
    this._commitBodyCache = new Map();
    this._moduleCache = new Map();
    this._authorsCache = null;
    this._branchContainsCache = new Map();
    this._blameLineCache = new Map();
  }

  _setBoundedCache(cache, key, value, maxSize = 500) {
    if (cache.has(key)) cache.delete(key);
    cache.set(key, value);
    if (cache.size > maxSize) {
      const oldestKey = cache.keys().next().value;
      cache.delete(oldestKey);
    }
  }

  dispose() {
    this.disposed = true;
    this.removeAllListeners();
  }

  async refresh(opts = {}) {
    if (this.disposed) return this.state;
    if (this._refreshing) {
      this._pendingRefresh = true;
      if (!this._pendingOpts) {
        this._pendingOpts = { ...opts };
      } else {
        this._pendingOpts = {
          ...this._pendingOpts,
          ...opts,
          skipRefs: Boolean(this._pendingOpts.skipRefs && opts.skipRefs),
          skipStashes: Boolean(this._pendingOpts.skipStashes && opts.skipStashes),
        };
      }
      return this._refreshing;
    }
    this._refreshing = this._doRefresh(opts).finally(() => {
      this._refreshing = null;
      if (this._pendingRefresh && !this.disposed) {
        const nextOpts = this._pendingOpts || {};
        this._pendingRefresh = false;
        this._pendingOpts = null;
        this.refresh(nextOpts).catch(() => {});
      }
    });
    return this._refreshing;
  }

  async _doRefresh(opts = {}) {
    if (this.disposed || !fs.existsSync(this.root)) return this.state;
    const showIgnored = opts.showIgnored ?? getConfig('showIgnored', false);
    const includeUntracked = opts.includeUntracked ?? getConfig('includeUntracked', true);

    const statusArgs = ['status', '--porcelain=v2', '--branch'];
    statusArgs.push(includeUntracked ? '-uall' : '-uno');
    if (showIgnored) statusArgs.push('--ignored=matching');

    const [statusRes, refs, stashes] = await Promise.all([
      runGit(this.root, statusArgs),
      opts.skipRefs ? Promise.resolve(this.state.refs) : this.getRefs().catch(() => this.state.refs),
      opts.skipStashes ? Promise.resolve(this.state.stashes) : this.getStashes().catch(() => this.state.stashes),
    ]);

    if (this.disposed) return this.state;

    const parsed = parseStatusPorcelainV2(statusRes.stdout);
    const operation = detectOperation(this.gitDir);
    const conflictedCount = parsed.entries.filter((e) => e.conflicted).length;

    const prevHead = this.state.headOid;
    const prevBranch = this.state.branch;
    const prevSignature = stateSignature(this.state);

    this.state = {
      ...parsed,
      operation,
      refs,
      stashes,
      conflictedCount,
    };

    if (prevSignature === stateSignature(this.state)) return this.state;

    this.emit('change', {
      repo: this,
      headChanged: prevHead !== this.state.headOid || prevBranch !== this.state.branch,
    });
    if (prevHead !== this.state.headOid) {
      this._authorsCache = null;
      this._branchContainsCache.clear();
    }
    return this.state;
  }

  async getRefs() {
    const sortMode = getConfig('branchSort', 'committerdate');
    const sortFlag = refSortFlag(sortMode);
    const fmt = [
      '%(refname)',
      '%(refname:short)',
      '%(objectname)',
      '%(upstream:short)',
      '%(upstream:track)',
      '%(HEAD)',
      '%(committerdate:iso-strict)',
      '%(subject)',
    ].join(LOG_SEP);
    const res = await runGit(this.root, ['for-each-ref', sortFlag, `--format=${fmt}`, 'refs/heads', 'refs/remotes', 'refs/tags']);
    const refs = parseRefs(res.stdout);
    if (sortMode === 'protectcurrentbranch') pinCurrentBranch(refs.local);
    return refs;
  }

  /**
   * Cheap fingerprint of the reference files.
   *
   * Used to decide whether a poll has to re-read refs and stashes at all.
   */
  refsStamp() {
    const gitDir = this.gitDir || path.join(this.root, '.git');
    const commonDir = this.commonDir();
    const parts = [
      this._statStamp(path.join(gitDir, 'HEAD')),
      this._statStamp(path.join(commonDir, 'packed-refs')),
      this._statStamp(path.join(commonDir, 'refs', 'stash')),
      // Loose references live below refs/ and are not part of packed-refs, so a
      // new or moved branch has to be detected as well.
      this._refsTreeStamp(path.join(commonDir, 'refs')),
    ];
    return parts.join('|');
  }

  /** The directory that holds the shared refs (the common dir of a worktree). */
  commonDir() {
    const gitDir = this.gitDir || path.join(this.root, '.git');
    try {
      const pointer = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
      if (pointer) return path.resolve(gitDir, pointer);
    } catch {
      // A normal repository has no commondir file.
    }
    return gitDir;
  }

  _statStamp(file) {
    try {
      const stat = fs.statSync(file);
      return `${file}:${stat.mtimeMs}:${stat.size}`;
    } catch {
      return `${file}:-`;
    }
  }

  /** Modification time of a file, zero when it does not exist. */
  _mtimeOf(file) {
    try {
      return fs.statSync(file).mtimeMs;
    } catch {
      return 0;
    }
  }

  /**
   * Aggregate summary of a reference directory.
   *
   * Every entry contributes, so a branch added to a repository with more than
   * 500 references is detected as well. The summary stays numeric to remain
   * small for huge reference trees.
   */
  _refsSummary(dir, depth = 0) {
    let entries;
    let dirStamp = 0;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
      dirStamp = fs.statSync(dir).mtimeMs;
    } catch {
      return { count: 0, mtimeSum: 0, dirStamp: 0, missing: true };
    }
    let count = 0;
    let mtimeSum = 0;
    for (const entry of entries) {
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 3) {
          const nested = this._refsSummary(target, depth + 1);
          count += nested.count;
          mtimeSum += nested.mtimeSum + nested.dirStamp;
        }
        continue;
      }
      count += 1;
      mtimeSum += this._mtimeOf(target);
    }
    return { count, mtimeSum, dirStamp, missing: false };
  }

  /** Fingerprint of the loose references, bounded so a huge repo stays cheap. */
  _refsTreeStamp(dir) {
    const summary = this._refsSummary(dir);
    if (summary.missing) return `${dir}:-`;
    return `${dir}:${summary.count}:${summary.mtimeSum.toFixed(3)}:${summary.dirStamp.toFixed(3)}`;
  }

  async getStashes() {
    const fmt = ['%gd', '%H', '%aI', '%gs'].join(LOG_SEP);
    const res = await runGit(this.root, ['stash', 'list', `--format=${fmt}`], { allowNonZero: true });
    return parseStashList(res.stdout);
  }

  async getStashFiles(stashRef) {
    const res = await runGit(this.root, ['stash', 'show', '--name-status', '--include-untracked', stashRef], { allowNonZero: true });
    return parseNameStatus(res.stdout);
  }

  async getLog(filter = {}) {
    const maxCount = filter.maxCount || getConfig('maxHistoryItems', 300);
    const skip = filter.skip || 0;
    const useGraph = filter.graph ?? getConfig('logGraph', true);

    // Check if search text is a direct commit SHA
    const text = (filter.text || '').trim();
    if (/^[0-9a-f]{7,40}$/i.test(text)) {
      const check = await runGit(this.root, ['rev-parse', '--verify', `${text}^{commit}`], { allowNonZero: true });
      if (check.code === 0) {
        const res = await runGit(this.root, ['log', '--no-walk', `--format=${LOG_FORMAT}`, check.stdout.trim()]);
        return parseLogWithGraph(res.stdout);
      }
    }

    const args = ['log', `--max-count=${maxCount}`, `--skip=${skip}`, `--format=${LOG_FORMAT}`];
    if (useGraph && !filter.filePath) args.push('--graph');

    if (filter.branch === '__ALL__') {
      args.push('--all');
    } else if (filter.branch && filter.branch !== '__CURRENT__' && isSafeRevision(filter.branch)) {
      args.push(filter.branch);
    }

    if (filter.noMerges) args.push('--no-merges');
    // `range` is an explicit rev range (e.g. `a..b`) pushed as a revision argument,
    // so it must stay a single positional argument for git log.
    if (filter.range && isSafeRange(filter.range)) args.push(filter.range);
    if (filter.author) args.push(`--author=${filter.author}`);
    if (filter.since) args.push(`--since=${filter.since}`);
    if (filter.until) args.push(`--until=${filter.until.length === 10 ? `${filter.until} 23:59:59` : filter.until}`);

    if (text) {
      if (filter.regex) args.push('-E');
      else args.push('-F');
      if (!filter.matchCase) args.push('--regexp-ignore-case');
      args.push(`--grep=${text}`);
    }

    if (filter.filePath) {
      args.push('--follow', '--', normalizeRel(filter.filePath));
    } else if (filter.paths) {
      const list = Array.isArray(filter.paths) ? filter.paths : String(filter.paths).split(/\s+/).filter(Boolean);
      if (list.length) args.push('--', ...list.map(normalizeRel));
    }

    const res = await runGit(this.root, args, { allowNonZero: true });
    if (res.code !== 0) return [];
    return parseLogWithGraph(res.stdout);
  }

  async getCommitFiles(sha) {
    if (this._commitFilesCache.has(sha)) return this._commitFilesCache.get(sha);
    const res = await runGit(this.root, ['diff-tree', '--no-commit-id', '--name-status', '-r', '-M', '--root', sha]);
    const files = parseNameStatus(res.stdout);
    this._setBoundedCache(this._commitFilesCache, sha, files);
    return files;
  }

  async getFirstParent(sha) {
    const res = await runGit(this.root, ['rev-list', '--parents', '-n', '1', sha], { allowNonZero: true });
    if (res.code !== 0) return '';
    const parts = res.stdout.trim().split(/\s+/);
    return parts.length > 1 ? parts[1] : '';
  }

  async getCommitBody(sha) {
    if (this._commitBodyCache.has(sha)) return this._commitBodyCache.get(sha);
    const res = await runGit(this.root, ['log', '-1', '--format=%B', sha]);
    const body = res.stdout.trim();
    this._setBoundedCache(this._commitBodyCache, sha, body);
    return body;
  }

  async getBranchesContaining(sha) {
    const key = String(sha || '').trim();
    if (!key) return [];
    const cached = this._branchContainsCache.get(key);
    if (cached) return cached;
    const res = await runGit(this.root, ['branch', '-a', '--contains', key, '--format=%(refname:short)'], { allowNonZero: true });
    if (res.code !== 0) return [];
    const branches = res.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
    this._setBoundedCache(this._branchContainsCache, key, branches, 200);
    return branches;
  }

  /**
   * Branches containing a commit without blocking the caller.
   *
   * The first request starts the git query and returns the cached value
   * (empty at first); the result is filled in when the query finishes.
   */
  getBranchesContainingDeferred(sha) {
    const key = String(sha || '').trim();
    if (!key) return { branches: [], ready: Promise.resolve([]) };
    const cached = this._branchContainsCache.get(key);
    if (cached) return { branches: cached, ready: Promise.resolve(cached) };
    const ready = this.getBranchesContaining(key)
      .then((branches) => {
        this._branchContainsCache.set(key, branches);
        return branches;
      })
      .catch(() => []);
    return { branches: [], ready };
  }

  async getRecentCommitMessages(limit = 30) {
    const res = await runGit(this.root, ['log', `--max-count=${limit}`, '--format=%s%x1e'], { allowNonZero: true });
    if (res.code !== 0) return [];
    const seen = new Set();
    const out = [];
    for (const m of res.stdout.split('\x1e').map((s) => s.trim()).filter(Boolean)) {
      if (!seen.has(m)) {
        seen.add(m);
        out.push(m);
      }
    }
    return out;
  }

  async getAuthors(limit = 5000) {
    const head = this.state.headOid || '';
    if (this._authorsCache && this._authorsCache.head === head) return this._authorsCache.authors;
    // The walk is bounded, so a repository with a huge history cannot stall
    // the author filter.
    const maxCount = Math.max(1, Number(limit) || 5000);
    const res = await runGit(this.root, ['shortlog', '-sne', '--all', `--max-count=${maxCount}`], { allowNonZero: true });
    let authors = [];
    if (res.code === 0) {
      authors = parseShortlog(res.stdout);
    } else {
      // Older git versions do not accept --max-count for shortlog, so the
      // bounded log walk is used as a fallback.
      const fallback = await runGit(this.root, ['log', '--all', `--max-count=${maxCount}`, '--format=%an%x1f%ae'], { allowNonZero: true });
      authors = fallback.code === 0 ? aggregateAuthors(fallback.stdout) : [];
    }
    authors.sort((a, b) => b.count - a.count);
    this._authorsCache = { head, authors };
    return authors;
  }

  async getOutgoingCommits(branch, upstream) {
    const target = upstream || '@{u}';
    const refRange = branch ? `${target}..${branch}` : `${target}..HEAD`;
    const res = await runGit(this.root, ['log', `--format=${LOG_FORMAT}`, refRange], { allowNonZero: true });
    if (res.code !== 0) return [];
    return parseLogWithGraph(res.stdout);
  }

  async getIncomingCommits(branch, upstream) {
    const target = upstream || '@{u}';
    const refRange = branch ? `${branch}..${target}` : `HEAD..${target}`;
    const res = await runGit(this.root, ['log', `--format=${LOG_FORMAT}`, refRange], { allowNonZero: true });
    if (res.code !== 0) return [];
    return parseLogWithGraph(res.stdout);
  }

  async getBlame(relPath, rev, lineRange) {
    const cleanRel = normalizeRel(relPath);
    const singleLine = Boolean(lineRange && lineRange.start && lineRange.end && lineRange.start === lineRange.end);
    // The cache key must follow the working copy, otherwise a file that was
    // edited after the last commit keeps showing the old author.
    const cacheKey = singleLine && !rev
      ? `${cleanRel}:${lineRange.start}:${this.state.headOid || ''}:${this._workspaceFingerprint(cleanRel)}`
      : '';
    if (singleLine && !rev) {
      const cached = this._blameLineCache.get(cacheKey);
      if (cached) return cached;
    }
    const args = ['blame', '--line-porcelain'];
    if (getConfig('blameIgnoreWhitespace', true)) args.push('-w');
    if (getConfig('blameDetectMoves', true)) args.push('-M');
    // Copy detection across the whole history is extremely slow in big
    // repositories, so single line queries never use it.
    if (getConfig('blameDetectCopies', true) && !singleLine) args.push('-C');
    if (lineRange && lineRange.start && lineRange.end) {
      args.push('-L', `${lineRange.start},${lineRange.end}`);
    }
    if (rev) args.push(rev);
    args.push('--', cleanRel);
    const res = await runGit(this.root, args, { allowNonZero: true });
    if (res.code !== 0) return [];
    const entries = parseBlamePorcelain(res.stdout);
    if (singleLine && !rev) {
      this._setBoundedCache(this._blameLineCache, cacheKey, entries, 200);
    }
    return entries;
  }

  /** Fingerprint of the working copy of a file inside the repository. */
  _workspaceFingerprint(relPath) {
    const file = path.join(this.root, normalizeRel(relPath));
    try {
      const stat = fs.statSync(file);
      return `${stat.mtimeMs}:${stat.size}:${stat.ctimeMs}`;
    } catch {
      return '-';
    }
  }

  async getSelectionHistory(relPath, startLine, endLine) {
    const res = await runGit(
      this.root,
      ['log', `-L`, `${startLine},${endLine}:${normalizeRel(relPath)}`],
      { allowNonZero: true }
    );
    return res.code === 0 ? res.stdout : '';
  }

  /**
   * Number of lines of a file in the working tree.
   *
   * Used to skip the automatic inline blame on very large files, where the
   * per caret blame query is too expensive.
   */
  async getBlob(ref, relPath) {
    const spec = ref === ':0' || ref === '' ? `:${normalizeRel(relPath)}` : `${ref}:${normalizeRel(relPath)}`;
    const res = await runGit(this.root, ['show', spec], { allowNonZero: true });
    return res.code === 0 ? res.stdout : '';
  }

  async getWorkingDiff(paths) {
    const args = ['diff', 'HEAD'];
    if (paths && paths.length) args.push('--', ...paths.map(normalizeRel));
    const res = await runGit(this.root, args, { allowNonZero: true });
    return res.stdout;
  }

  async getFileHunks(relPath) {
    const res = await runGit(this.root, ['diff', '--no-color', '-U3', '--', normalizeRel(relPath)], { allowNonZero: true });
    return parseUnifiedDiffHunks(res.stdout);
  }

  async getDiffBetweenRefs(refA, refB) {
    const res = await runGit(this.root, ['diff', '--name-status', '-M', refA, refB], { allowNonZero: true });
    return parseNameStatus(res.stdout);
  }

  async getDiffWithWorkingTree(ref) {
    const res = await runGit(this.root, ['diff', '--name-status', '-M', ref], { allowNonZero: true });
    return parseNameStatus(res.stdout);
  }

  async getWorktrees() {
    const res = await runGit(this.root, ['worktree', 'list', '--porcelain'], { allowNonZero: true });
    return parseWorktrees(res.stdout);
  }

  async getRemotes() {
    const res = await runGit(this.root, ['remote', '-v'], { allowNonZero: true });
    return parseRemotes(res.stdout);
  }

  /**
   * Detect IDEA-style "Module" for a relative file path (nearest ancestor containing build descriptor).
   * Cached per directory for zero steady-state IO.
   */
  detectModule(relPath) {
    const markers = ['pom.xml', 'build.gradle', 'build.gradle.kts', 'package.json', 'go.mod', 'Cargo.toml', 'CMakeLists.txt', 'pyproject.toml', 'setup.py', 'build.xml'];
    let dir = path.dirname(normalizeRel(relPath));
    while (dir && dir !== '.' && dir !== '/') {
      if (this._moduleCache.has(dir)) {
        const hit = this._moduleCache.get(dir);
        if (hit !== null) return hit;
      } else {
        const abs = path.join(this.root, dir);
        let found = null;
        try {
          const names = fs.readdirSync(abs);
          if (markers.some((m) => names.includes(m))) found = dir;
        } catch {
          found = null;
        }
        this._moduleCache.set(dir, found);
        if (found !== null) return found;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return this.name;
  }
}

module.exports = {
  Repo,
  resolveGitDir,
  detectOperation,
  refSortFlag,
  pinCurrentBranch,
};
