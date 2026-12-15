'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { EventEmitter } = require('events');
const { Repo, resolveGitDir } = require('./git/repo');
const { getConfig, isSameOrChildPath, normalizeRel, normalizePathForComparison } = require('./util');

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'target', '.venv', 'venv', '__pycache__', '.idea', '.vscode']);
const MAX_REPOS = 24;
const DEFAULT_CL_ID = 'default';

class GitContext extends EventEmitter {
  constructor(extensionContext) {
    super();
    this.ext = extensionContext;
    this.repos = [];
    this.activeRepo = null;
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

  discoverRepos(workspaceFolders = []) {
    const depthLimit = Math.min(3, Math.max(0, Number(getConfig('scanSubfolders', 2))));
    const foundRoots = [];
    const seen = new Set();

    const scan = (dir, depth) => {
      if (foundRoots.length >= MAX_REPOS) return;
      const resolved = path.resolve(dir);
      if (seen.has(resolved)) return;
      if (resolveGitDir(resolved)) {
        seen.add(resolved);
        foundRoots.push(resolved);
        return;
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
        scan(path.join(resolved, ent.name), depth + 1);
      }
    };

    for (const folder of workspaceFolders) {
      const fsPath = typeof folder === 'string' ? folder : folder.uri.fsPath;
      const parentRoot = this.findRepoRoot(fsPath);
      if (parentRoot) {
        const resolved = this.normalizeRoot(parentRoot);
        if (!seen.has(resolved)) {
          seen.add(resolved);
          foundRoots.push(resolved);
        }
      }
      scan(fsPath, 0);
    }

    // Dispose removed repos
    const nextSet = new Set(foundRoots);
    for (const old of this.repos) {
      if (!nextSet.has(old.root)) old.dispose();
    }

    const existingMap = new Map(this.repos.map((r) => [r.root, r]));
    this.repos = foundRoots.map((root) => {
      if (existingMap.has(root)) return existingMap.get(root);
      const r = new Repo(root);
      r.on('change', (ev) => this.emit('repoChange', ev));
      return r;
    });

    if (!this.activeRepo || !nextSet.has(this.activeRepo.root)) {
      this.activeRepo = this.repos[0] || null;
    }
    this.emit('reposChanged', this.repos);
    return this.repos;
  }

  normalizeRoot(root) {
    return normalizePathForComparison(root);
  }

  findRepoRoot(fsPath) {
    if (!fsPath) return null;
    let current = path.resolve(fsPath);
    try {
      if (fs.statSync(current).isFile()) current = path.dirname(current);
    } catch {
      current = path.dirname(current);
    }
    while (true) {
      if (resolveGitDir(current)) return current;
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    try {
      const topLevel = execFileSync(getConfig('gitPath', 'git') || 'git', [
        '-C', path.resolve(fsPath), 'rev-parse', '--show-toplevel',
      ], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      return topLevel && resolveGitDir(topLevel) ? topLevel : null;
    } catch {
      return null;
    }
  }

  registerRepo(root) {
    const normalized = this.normalizeRoot(root);
    const existing = this.repos.find((repo) => this.normalizeRoot(repo.root) === normalized);
    if (existing) return existing;
    const repo = new Repo(root);
    repo.on('change', (ev) => this.emit('repoChange', ev));
    this.repos.push(repo);
    if (!this.activeRepo) this.activeRepo = repo;
    this.emit('reposChanged', this.repos);
    return repo;
  }

  ensureRepoForFile(fsPath) {
    if (!fsPath) return null;
    let best = null;
    for (const repo of this.repos) {
      if (isSameOrChildPath(repo.root, fsPath) && (!best || repo.root.length > best.root.length)) best = repo;
    }
    if (best) return best;
    const root = this.findRepoRoot(fsPath);
    if (!root) return null;
    const repo = this.registerRepo(root);
    repo.refresh().catch(() => {});
    return repo;
  }

  async refreshAll(opts) {
    await Promise.all(this.repos.map((r) => r.refresh(opts).catch(() => {})));
  }

  repoForFile(fsPath) {
    if (!fsPath) return this.activeRepo;
    let best = null;
    for (const r of this.repos) {
      if (isSameOrChildPath(r.root, fsPath)) {
        if (!best || r.root.length > best.root.length) best = r;
      }
    }
    return best || this.activeRepo;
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

  getChangelistForFile(repoRoot, relPath) {
    const key = `${repoRoot}::${normalizeRel(relPath)}`;
    const assigned = this._changelists.assignments[key];
    if (assigned && this._changelists.lists.some((l) => l.id === assigned)) return assigned;
    return this._changelists.activeId || DEFAULT_CL_ID;
  }

  /* ──────────────────────── Favorite Branches ★ ──────────────────────── */

  favoriteKey(repoRoot, branchName) {
    return `${repoRoot}::${branchName}`;
  }

  isFavoriteBranch(repoRoot, branchName) {
    return this._favorites.has(this.favoriteKey(repoRoot, branchName));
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
