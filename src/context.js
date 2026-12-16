'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { EventEmitter } = require('events');
const { Repo, resolveGitDir } = require('./git/repo');
const { mapWithPool } = require('./git/cli');
const { logConsole } = require('./git/cli');
const { getConfig, isSameOrChildPath, normalizeRel, normalizePathForComparison } = require('./util');
const { updateRepoPresentation } = require('./ui/repoPresentation');

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'target', '.venv', 'venv', '__pycache__',
  '.idea', '.vscode', '.gradle', 'vendor', 'bin', 'obj', '.next', 'coverage', '.mvn', 'Pods',
]);
const DEFAULT_MAX_REPOS = 64;
const MAX_SCAN_DEPTH = 6;
const DEFAULT_SCAN_DEPTH = 3;
const MAX_SCAN_DIRECTORIES = 20000;
const SCAN_TIME_LIMIT_MS = 3000;
const MAX_ADAPTIVE_SCAN_DIRECTORIES = 4000;
const ADAPTIVE_SCAN_TIME_LIMIT_MS = 3000;
const ADAPTIVE_SCAN_CHUNK = 10;
const MAX_NESTED_PROBE_DEPTH = 64;
const MAX_NESTED_PROBE_CACHE = 256;
const NESTED_PROBE_TTL_MS = 30000;
const DEFAULT_REFRESH_CONCURRENCY = 4;
const MAX_MISSING_PROBES = 64;
const MISSING_PROBE_TTL_MS = 5000;
const DEFAULT_CL_ID = 'default';
const execFileAsync = promisify(execFile);

class GitContext extends EventEmitter {
  constructor(extensionContext) {
    super();
    this.ext = extensionContext;
    this._getConfig = extensionContext?.getConfig || getConfig;
    this.repos = [];
    this.activeRepo = null;
    this._dynamicRoots = new Set();
    this._workspaceFolders = [];
    this._ensurePromises = new Map();
    this._adaptiveScanPromises = new Map();
    this._nestedProbeCache = new Map();
    this._missingDirectoryProbes = new Map();
    this._changelists = this._loadState('ideaGit.changelists', {
      activeId: DEFAULT_CL_ID,
      lists: [{ id: DEFAULT_CL_ID, name: 'Changes', comment: '' }],
      assignments: {}, // key: `${repoRoot}::${relPath}` -> changelistId
    });
    this._favorites = new Set(this._loadState('ideaGit.favoriteBranches', []));
  }

  _loadState(key, fallback) {
    try {
      return this.ext?.workspaceState?.get(key, fallback) ?? fallback;
    } catch {
      return fallback;
    }
  }

  _saveState(key, value) {
    try {
      this.ext?.workspaceState?.update(key, value);
    } catch {
      // ignore in headless tests
    }
  }

  /** Maximum number of repositories discovered by the workspace scan. */
  get maxRepos() {
    const configured = Number(this._getConfig('maxRepos', DEFAULT_MAX_REPOS));
    return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : DEFAULT_MAX_REPOS;
  }

  get scanDepth() {
    const configured = Number(this._getConfig('scanSubfolders', DEFAULT_SCAN_DEPTH));
    const depth = Math.min(MAX_SCAN_DEPTH, Math.max(0, Number.isFinite(configured) ? Math.floor(configured) : DEFAULT_SCAN_DEPTH));
    return depth > 0 ? depth + 1 : depth;
  }

  /** Cheap key used to deduplicate scanned directories without touching the file system. */
  _scanKey(dir) {
    const resolved = path.resolve(dir);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }

  async discoverRepos(workspaceFolders = []) {
    this._workspaceFolders = workspaceFolders.map((folder) => typeof folder === 'string' ? folder : folder.uri.fsPath);
    const depthLimit = this.scanDepth;
    const foundRoots = [];
    const seen = new Set();
    const visited = new Set();

    const budget = { visited: 0, deadline: Date.now() + SCAN_TIME_LIMIT_MS, exhausted: false };
    const scan = (dir, depth) => {
      if (foundRoots.length >= this.maxRepos) return false;
      const lexicalDir = path.resolve(dir);
      const scanKey = this._scanKey(lexicalDir);
      if (visited.has(scanKey)) return true;
      visited.add(scanKey);
      budget.visited += 1;
      if (budget.visited > MAX_SCAN_DIRECTORIES || Date.now() >= budget.deadline) {
        budget.exhausted = true;
        return false;
      }
      const isRepo = Boolean(resolveGitDir(lexicalDir));
      if (isRepo) {
        const repoKey = this.normalizeRoot(lexicalDir);
        if (!seen.has(repoKey)) {
          seen.add(repoKey);
          foundRoots.push(lexicalDir);
        }
      }
      if (isRepo && (this._getConfig('scanNestedRepos', true) === false || depth >= depthLimit)) return true;
      if (depth >= depthLimit) return true;
      let entries;
      try {
        entries = fs.readdirSync(lexicalDir, { withFileTypes: true });
      } catch {
        return true;
      }
      for (const ent of entries) {
        if (!ent.isDirectory() || SKIP_DIRS.has(ent.name) || ent.name.startsWith('.')) continue;
        if (!scan(path.join(lexicalDir, ent.name), depth + 1)) return false;
      }
      return true;
    };

    for (const folder of workspaceFolders) {
      const fsPath = typeof folder === 'string' ? folder : folder.uri.fsPath;
      const parentRoot = await this.findRepoRoot(fsPath, { allowWorkspaceParent: true });
      if (parentRoot) {
        const resolved = this.normalizeRoot(parentRoot);
        if (!seen.has(resolved)) {
          seen.add(resolved);
          foundRoots.push(parentRoot);
        }
      }
      scan(fsPath, 0);
      if (budget.exhausted) break;
    }
    if (budget.exhausted) logConsole(`Repository scan stopped after visiting ${budget.visited} directories or ${SCAN_TIME_LIMIT_MS}ms; increase scanSubfolders or open a deeper folder to discover more repositories.`);

    for (const root of this._dynamicRoots) {
      if (seen.has(root)) continue;
      const existing = this.repos.find((repo) => this.normalizeRoot(repo.root) === root);
      if (!existing || !fs.existsSync(existing.root)) {
        this._dynamicRoots.delete(root);
        continue;
      }
      seen.add(root);
      foundRoots.push(existing.root);
    }

    // Dispose removed repos
    const nextSet = new Set(foundRoots.map((root) => this.normalizeRoot(root)));
    for (const old of this.repos) {
      if (!nextSet.has(this.normalizeRoot(old.root))) old.dispose();
    }

    const existingMap = new Map(this.repos.map((r) => [this.normalizeRoot(r.root), r]));
    this.repos = foundRoots.map((root) => {
      if (existingMap.has(this.normalizeRoot(root))) return existingMap.get(this.normalizeRoot(root));
      const r = new Repo(root);
      r.on('change', (ev) => this.emit('repoChange', ev));
      return r;
    });
    updateRepoPresentation(this.repos, this._workspaceFolders);

    if (!this.activeRepo || !nextSet.has(this.normalizeRoot(this.activeRepo.root))) {
      this.activeRepo = this.repos[0] || null;
      this.emit('activeRepoChanged', this.activeRepo);
    }
    this.emit('reposChanged', this.repos);
    return this.repos;
  }

  normalizeRoot(root) {
    return normalizePathForComparison(root);
  }

  async findRepoRoot(fsPath, options = {}) {
    if (!fsPath) return null;
    const workspaceFolders = (options.workspaceFolders || this._workspaceFolders)
      .map((folder) => path.resolve(folder));
    const homeDir = path.resolve(options.homeDir || os.homedir());
    const stopAtWorkspace = (current) => !options.allowWorkspaceParent && workspaceFolders.some((folder) => current === folder);
    let current = path.resolve(fsPath);
    const fileDirectory = path.dirname(current);
    try {
      if (fs.statSync(current).isFile()) current = path.dirname(current);
    } catch {
      current = path.dirname(current);
    }
    while (true) {
      if (current === homeDir) break;
      if (resolveGitDir(current)) return current;
      if (stopAtWorkspace(current)) break;
      if (!options.allowWorkspaceParent && workspaceFolders.some((folder) => isSameOrChildPath(current, folder))) break;
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    try {
      const { stdout } = await execFileAsync(this._getConfig('gitPath', 'git') || 'git', [
        '-C', fileDirectory, 'rev-parse', '--show-toplevel',
      ], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
      const topLevel = stdout.trim();
      const normalizedHome = this.normalizeRoot(homeDir);
      const outsideWorkspace = !workspaceFolders.some((folder) => isSameOrChildPath(folder, topLevel));
      const stoppedAtWorkspace = workspaceFolders.some((folder) => path.resolve(folder) === current);
      return topLevel && this.normalizeRoot(topLevel) !== normalizedHome && !(outsideWorkspace && stoppedAtWorkspace) && resolveGitDir(topLevel) ? topLevel : null;
    } catch {
      return null;
    }
  }

  registerRepo(root) {
    const normalized = this.normalizeRoot(root);
    const existing = this.repos.find((repo) => this.normalizeRoot(repo.root) === normalized);
    if (existing) {
      this._dynamicRoots.add(normalized);
      return existing;
    }
    const repo = new Repo(root);
    this._dynamicRoots.add(normalized);
    repo.on('change', (ev) => this.emit('repoChange', ev));
    this.repos.push(repo);
    updateRepoPresentation(this.repos, this._workspaceFolders);
    if (!this.activeRepo) this.activeRepo = repo;
    this.emit('activeRepoChanged', this.activeRepo);
    this.emit('reposChanged', this.repos);
    return repo;
  }

  async ensureRepoForFile(fsPath) {
    if (!fsPath) return null;
    let directory = fsPath;
    try {
      if (fs.statSync(directory).isFile()) directory = path.dirname(directory);
    } catch {
      directory = path.dirname(directory);
    }
    const known = this.repos.some((repo) => isSameOrChildPath(repo.root, fsPath));
    if (!known) this._scheduleAdaptiveScan(directory, null);
    let bestAfterScan = null;
    for (const repo of this.repos) {
      if (isSameOrChildPath(repo.root, fsPath) && (!bestAfterScan || repo.root.length > bestAfterScan.root.length)) bestAfterScan = repo;
    }
    if (bestAfterScan) {
      // The file can still belong to a repository nested deeper than the one we
      // know about, for example when the workspace scan did not reach that
      // depth. Probe the path with plain file system calls so the innermost
      // repository keeps the file without waiting for a scan.
      const nestedRoot = this._findNestedRepoRoot(directory, bestAfterScan.root);
      if (nestedRoot) {
        const repo = this.registerRepo(nestedRoot);
        this._clearMissingProbes(nestedRoot);
        this._scheduleSiblingScan(nestedRoot);
        await repo.refresh();
        return repo;
      }
      return bestAfterScan;
    }
    const lastProbe = this._missingDirectoryProbes.get(path.dirname(fsPath));
    if (lastProbe && Date.now() - lastProbe < MISSING_PROBE_TTL_MS) return null;
    const key = `${this.normalizeRoot(directory)}::${this.normalizeRoot(fsPath)}`;
    if (this._ensurePromises.has(key)) return this._ensurePromises.get(key);
    const promise = (async () => {
      const root = await this.findRepoRoot(fsPath);
      if (!root) {
        this._recordMissingProbe(path.dirname(fsPath));
        return null;
      }
      const repo = this.registerRepo(root);
      this._clearMissingProbes(root);
      this._scheduleSiblingScan(root);
      await repo.refresh();
      return repo;
    })().finally(() => this._ensurePromises.delete(key));
    this._ensurePromises.set(key, promise);
    return promise;
  }

  /** Look for sibling repositories next to a repository that was just discovered. */
  _scheduleSiblingScan(repoRoot) {
    const parent = path.dirname(path.resolve(repoRoot));
    const insideWorkspace = this._workspaceFolders.some((folder) => isSameOrChildPath(folder, parent));
    if (!insideWorkspace) return;
    this._scheduleAdaptiveScan(parent, null);
  }

  /**
   * Find a repository that sits between the file and the repository that is
   * known to contain it. Only plain file system calls are used, so the file
   * open path stays fast.
   */
  _findNestedRepoRoot(fsPath, knownRoot) {
    const boundary = this.normalizeRoot(knownRoot);
    const startKey = this.normalizeRoot(path.resolve(fsPath));
    // The probe only looks for a repository nested inside the known one, so it
    // must not walk past the known repository.
    if (!isSameOrChildPath(knownRoot, path.resolve(fsPath))) return null;
    const cached = this._nestedProbeCache.get(startKey);
    if (cached && cached.boundary === boundary && Date.now() - cached.at < NESTED_PROBE_TTL_MS) {
      return this._isUnregisteredRepoRoot(cached.result);
    }
    const homeDir = path.resolve(os.homedir());
    let current = path.resolve(fsPath);
    let result = null;
    for (let level = 0; level <= MAX_NESTED_PROBE_DEPTH; level += 1) {
      const key = this.normalizeRoot(current);
      if (key === boundary) break;
      if (current === homeDir) break;
      if (resolveGitDir(current)) {
        // A repository that is already known stops the walk: the probe only
        // reports a repository that is nested inside the known one.
        result = this._isRegisteredRepoRoot(current) ? null : current;
        break;
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    this._rememberNestedProbe(startKey, boundary, result);
    return this._isUnregisteredRepoRoot(result);
  }

  /** A probe result only counts while the repository it found is still unknown. */
  _isUnregisteredRepoRoot(root) {
    if (!root) return null;
    return this._isRegisteredRepoRoot(root) ? null : root;
  }

  /** True when the path is one of the repositories we already know. */
  _isRegisteredRepoRoot(root) {
    const key = this.normalizeRoot(root);
    return this.repos.some((repo) => this.normalizeRoot(repo.root) === key);
  }

  /** Remember a probe result so the next file in the same folder is cheap. */
  _rememberNestedProbe(startKey, boundary, result) {
    if (this._nestedProbeCache.size >= MAX_NESTED_PROBE_CACHE) {
      const oldest = this._nestedProbeCache.keys().next().value;
      this._nestedProbeCache.delete(oldest);
    }
    this._nestedProbeCache.set(startKey, { boundary, result, at: Date.now() });
  }

  /**
   * Run the on-demand scan in the background so opening a file never waits for it.
   * The repository list is refreshed through `reposChanged` once the scan is done.
   */
  _scheduleAdaptiveScan(directory, containingRoot) {
    const key = this._scanKey(directory);
    if (this._adaptiveScanPromises.has(key)) return this._adaptiveScanPromises.get(key);
    let settle;
    const deferred = new Promise((resolve) => { settle = resolve; });
    this._adaptiveScanPromises.set(key, deferred);
    setTimeout(() => {
      this.scanReposAround(directory, containingRoot)
        .catch((err) => {
          logConsole(`Adaptive repository scan failed under ${directory}: ${err && err.message ? err.message : err}`);
        })
        .finally(() => settle());
    }, 0);
    return deferred;
  }

  /** Wait until the scheduled on-demand scans are finished (used by the tests). */
  async waitForAdaptiveScans() {
    for (let round = 0; round < 5; round += 1) {
      const pending = Array.from(this._adaptiveScanPromises.values());
      if (!pending.length) return;
      await Promise.all(pending.map((promise) => Promise.resolve(promise).catch(() => {})));
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  async scanReposAround(directory, containingRoot) {
    const root = path.resolve(directory);
    if (containingRoot && this.normalizeRoot(containingRoot) === this.normalizeRoot(root)) return;
    const containingKey = containingRoot ? this.normalizeRoot(containingRoot) : null;
    const seen = new Set(this.repos.map((repo) => this.normalizeRoot(repo.root)));
    const discovered = [];
    const scanned = new Set();
    const budget = { visited: 0, deadline: Date.now() + ADAPTIVE_SCAN_TIME_LIMIT_MS, exhausted: false };
    const stack = [{ dir: root, depth: 0 }];
    while (stack.length) {
      const batch = stack.splice(0, ADAPTIVE_SCAN_CHUNK);
      for (const { dir, depth } of batch) {
        if (this.repos.length + discovered.length >= this.maxRepos) { stack.length = 0; break; }
        const lexicalDir = path.resolve(dir);
        const scanKey = this._scanKey(lexicalDir);
        if (scanned.has(scanKey)) continue;
        scanned.add(scanKey);
        budget.visited += 1;
        if (budget.visited > MAX_ADAPTIVE_SCAN_DIRECTORIES || Date.now() >= budget.deadline) {
          budget.exhausted = true;
          stack.length = 0;
          break;
        }
        if (resolveGitDir(lexicalDir)) {
          // Only a repository needs the normalized key, and resolving it touches
          // the file system, so it stays off the path of every plain directory.
          const repoKey = this.normalizeRoot(lexicalDir);
          if (seen.has(repoKey) && repoKey !== containingKey) continue;
          if (!seen.has(repoKey)) {
            seen.add(repoKey);
            discovered.push(lexicalDir);
          }
          if (this._getConfig('scanNestedRepos', true) === false) continue;
        }
        if (depth >= MAX_SCAN_DEPTH) continue;
        let entries;
        try {
          entries = fs.readdirSync(lexicalDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (entry.isDirectory() && !SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) {
            stack.push({ dir: path.join(lexicalDir, entry.name), depth: depth + 1 });
          }
        }
      }
      if (stack.length) await new Promise((resolve) => setImmediate(resolve));
    }
    if (budget.exhausted) {
      logConsole(`Adaptive repository scan stopped after visiting ${budget.visited} directories or ${ADAPTIVE_SCAN_TIME_LIMIT_MS}ms under ${root}; open a deeper folder or raise ideaGit.scanSubfolders to discover more repositories.`);
    }
    const added = [];
    for (const repoRoot of discovered) {
      if (!this.repos.some((repo) => this.normalizeRoot(repo.root) === this.normalizeRoot(repoRoot))) added.push(this.registerRepo(repoRoot));
    }
    if (added.length) await Promise.all(added.map((repo) => repo.refresh().catch(() => {})));
  }

  _recordMissingProbe(directory) {
    if (this._missingDirectoryProbes.size >= MAX_MISSING_PROBES) {
      const oldest = this._missingDirectoryProbes.keys().next().value;
      this._missingDirectoryProbes.delete(oldest);
    }
    this._missingDirectoryProbes.set(directory, Date.now());
  }

  /** Drop the negative probes of a directory once a repository shows up there. */
  _clearMissingProbes(root) {
    for (const directory of Array.from(this._missingDirectoryProbes.keys())) {
      if (directory === root || isSameOrChildPath(root, directory)) this._missingDirectoryProbes.delete(directory);
    }
  }

  async refreshAll(opts) {
    const limit = Math.min(32, Math.max(1, Number(this._getConfig('refreshConcurrency', DEFAULT_REFRESH_CONCURRENCY)) || DEFAULT_REFRESH_CONCURRENCY));
    await mapWithPool(this.repos, (repo) => repo.refresh(opts).catch(() => {}), limit);
  }

  async repoForFile(fsPath) {
    if (!fsPath) return this.activeRepo;
    return this.ensureRepoForFile(fsPath);
  }

  setActiveRepo(repo) {
    if (repo && repo !== this.activeRepo) {
      this.activeRepo = repo;
      this.emit('activeRepoChanged', repo);
    }
  }

  /* ──────────────────────── Multi-Changelist Management ──────────────────────── */

  getChangelists() {
    return this._changelists;
  }

  createChangelist(name, comment = '', setActive = false) {
    const id = `cl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const cl = { id, name: name.trim(), comment: comment.trim() };
    this._changelists.lists.push(cl);
    if (setActive) this._changelists.activeId = id;
    this._saveState('ideaGit.changelists', this._changelists);
    this.emit('changelistsChanged', this._changelists);
    return cl;
  }

  setActiveChangelist(id) {
    if (!this._changelists.lists.some((l) => l.id === id)) return;
    this._changelists.activeId = id;
    this._saveState('ideaGit.changelists', this._changelists);
    this.emit('changelistsChanged', this._changelists);
  }

  renameChangelist(id, name, comment) {
    const cl = this._changelists.lists.find((l) => l.id === id);
    if (!cl) return;
    if (name !== undefined) cl.name = name.trim() || cl.name;
    if (comment !== undefined) cl.comment = comment;
    this._saveState('ideaGit.changelists', this._changelists);
    this.emit('changelistsChanged', this._changelists);
  }

  deleteChangelist(id) {
    if (id === DEFAULT_CL_ID) return;
    this._changelists.lists = this._changelists.lists.filter((l) => l.id !== id);
    for (const [k, v] of Object.entries(this._changelists.assignments)) {
      if (v === id) delete this._changelists.assignments[k];
    }
    if (this._changelists.activeId === id) this._changelists.activeId = DEFAULT_CL_ID;
    this._saveState('ideaGit.changelists', this._changelists);
    this.emit('changelistsChanged', this._changelists);
  }

  moveFilesToChangelist(repoRoot, relPaths, targetId) {
    for (const p of relPaths) {
      const key = `${repoRoot}::${normalizeRel(p)}`;
      if (targetId === DEFAULT_CL_ID) delete this._changelists.assignments[key];
      else this._changelists.assignments[key] = targetId;
    }
    this._saveState('ideaGit.changelists', this._changelists);
    this.emit('changelistsChanged', this._changelists);
  }

  /** Keys that may hold the assignment of a file across v1.1.0/v1.1.1 roots. */
  _changelistKeyCandidates(repoRoot, relPath) {
    const rel = normalizeRel(relPath);
    const keys = [`${repoRoot}::${rel}`];
    const legacyRoot = this.normalizeRoot(repoRoot);
    if (legacyRoot && legacyRoot !== repoRoot) keys.push(`${legacyRoot}::${rel}`);
    return keys;
  }

  getChangelistForFile(repoRoot, relPath) {
    const assigned = this._changelistKeyCandidates(repoRoot, relPath)
      .map((key) => this._changelists.assignments[key])
      .find(Boolean);
    if (assigned && this._changelists.lists.some((l) => l.id === assigned)) return assigned;
    return this._changelists.activeId || DEFAULT_CL_ID;
  }

  /* ──────────────────────── Favorite Branches ★ ──────────────────────── */

  favoriteKey(repoRoot, branchName) {
    return `${repoRoot}::${branchName}`;
  }

  isFavoriteBranch(repoRoot, branchName) {
    if (this._favorites.has(this.favoriteKey(repoRoot, branchName))) return true;
    const legacyRoot = this.normalizeRoot(repoRoot);
    return Boolean(legacyRoot) && this._favorites.has(this.favoriteKey(legacyRoot, branchName));
  }

  toggleFavoriteBranch(repoRoot, branchName) {
    const key = this.favoriteKey(repoRoot, branchName);
    if (this._favorites.has(key)) this._favorites.delete(key);
    else this._favorites.add(key);
    this._saveState('ideaGit.favoriteBranches', Array.from(this._favorites));
    this.emit('favoritesChanged');
    return this._favorites.has(key);
  }

  dispose() {
    for (const r of this.repos) r.dispose();
    this.repos = [];
    this.removeAllListeners();
  }
}

module.exports = {
  GitContext,
  DEFAULT_CL_ID,
};
