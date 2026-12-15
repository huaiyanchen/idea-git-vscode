'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { EventEmitter } = require('events');
const { Repo, resolveGitDir } = require('./git/repo');
const { mapWithPool } = require('./git/cli');
const { getConfig, isSameOrChildPath, normalizeRel, normalizePathForComparison } = require('./util');

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'target', '.venv', 'venv', '__pycache__',
  '.idea', '.vscode', '.gradle', 'vendor', 'bin', 'obj', '.next', 'coverage', '.mvn', 'Pods',
]);
const DEFAULT_MAX_REPOS = 64;
const DEFAULT_REFRESH_CONCURRENCY = 4;
const MAX_MISSING_PROBES = 64;
const MISSING_PROBE_TTL_MS = 5000;
const DEFAULT_CL_ID = 'default';
const execFileAsync = promisify(execFile);

class GitContext extends EventEmitter {
  constructor(extensionContext) {
    super();
    this.ext = extensionContext;
    this.repos = [];
    this.activeRepo = null;
    this._dynamicRoots = new Set();
    this._workspaceFolders = [];
    this._ensurePromises = new Map();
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
    const configured = Number(getConfig('maxRepos', DEFAULT_MAX_REPOS));
    return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : DEFAULT_MAX_REPOS;
  }

  async discoverRepos(workspaceFolders = []) {
    this._workspaceFolders = workspaceFolders.map((folder) => typeof folder === 'string' ? folder : folder.uri.fsPath);
    const depthLimit = Math.min(3, Math.max(0, Number(getConfig('scanSubfolders', 2))));
    const foundRoots = [];
    const seen = new Set();
    const discoveredRoots = new Map();

    const maxRepos = this.maxRepos;
    const scan = (dir, depth) => {
      if (foundRoots.length >= maxRepos) return;
      const lexicalDir = path.resolve(dir);
      const resolved = this.normalizeRoot(dir);
      if (seen.has(resolved)) return discoveredRoots.get(resolved);
      if (resolveGitDir(resolved)) {
        seen.add(resolved);
        foundRoots.push(lexicalDir);
        discoveredRoots.set(resolved, lexicalDir);
        return lexicalDir;
      }
      if (depth >= depthLimit) return;
      let entries;
      try {
        entries = fs.readdirSync(resolved, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (!ent.isDirectory() || SKIP_DIRS.has(ent.name) || ent.name.startsWith('.')) continue;
        scan(path.join(lexicalDir, ent.name), depth + 1);
      }
    };

    for (const folder of workspaceFolders) {
      const fsPath = typeof folder === 'string' ? folder : folder.uri.fsPath;
      const parentRoot = await this.findRepoRoot(fsPath, { allowWorkspaceParent: true });
      if (parentRoot) {
        const resolved = this.normalizeRoot(parentRoot);
        if (!seen.has(resolved)) {
          seen.add(resolved);
          foundRoots.push(parentRoot);
          discoveredRoots.set(resolved, parentRoot);
        }
      }
      scan(fsPath, 0);
    }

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
      const { stdout } = await execFileAsync(getConfig('gitPath', 'git') || 'git', [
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
    if (!this.activeRepo) this.activeRepo = repo;
    this.emit('activeRepoChanged', this.activeRepo);
    this.emit('reposChanged', this.repos);
    return repo;
  }

  async ensureRepoForFile(fsPath) {
    if (!fsPath) return null;
    let best = null;
    for (const repo of this.repos) {
      if (isSameOrChildPath(repo.root, fsPath) && (!best || repo.root.length > best.root.length)) best = repo;
    }
    if (best) return best;
    const lastProbe = this._missingDirectoryProbes.get(path.dirname(fsPath));
    if (lastProbe && Date.now() - lastProbe < MISSING_PROBE_TTL_MS) return null;
    const key = this.normalizeRoot(fsPath);
    if (this._ensurePromises.has(key)) return this._ensurePromises.get(key);
    const promise = (async () => {
      const root = await this.findRepoRoot(fsPath);
      if (!root) {
        this._recordMissingProbe(path.dirname(fsPath));
        return null;
      }
      const repo = this.registerRepo(root);
      this._clearMissingProbes(root);
      await repo.refresh();
      return repo;
    })().finally(() => this._ensurePromises.delete(key));
    this._ensurePromises.set(key, promise);
    return promise;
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
    const limit = Math.min(32, Math.max(1, Number(getConfig('refreshConcurrency', DEFAULT_REFRESH_CONCURRENCY)) || DEFAULT_REFRESH_CONCURRENCY));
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
