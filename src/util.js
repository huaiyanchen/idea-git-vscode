'use strict';

const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const normalizedPathCache = new Map();
let normalizedPathTtlMs = 2000;
let normalizedPathNow = () => Date.now();

function setNormalizedPathCacheOptions(options = {}) {
  if (typeof options.ttlMs === 'number') normalizedPathTtlMs = options.ttlMs;
  if (typeof options.now === 'function') normalizedPathNow = options.now;
  if (options.reset) normalizedPathCache.clear();
}

function getVscode() {
  try {
    return require('vscode');
  } catch {
    return null;
  }
}

function getConfig(key, fallback) {
  const vscode = getVscode();
  if (!vscode) return fallback;
  return vscode.workspace.getConfiguration('ideaGit').get(key, fallback);
}

function toPosix(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
}

function normalizeRel(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

function debounce(fn, ms) {
  let timer = null;
  const wrapped = (...args) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, ms);
  };
  wrapped.cancel = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  return wrapped;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getNonce() {
  return crypto.randomBytes(16).toString('hex');
}

function shortSha(sha) {
  return String(sha || '').slice(0, 8);
}

function formatDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function relativeTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const diff = Math.max(0, Date.now() - d.getTime()) / 1000;
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  if (diff < 86400 * 30) return `${Math.floor(diff / 86400)}d ago`;
  return formatDate(iso).slice(0, 10);
}

/**
 * Path flavour of a named platform.
 *
 * The explicit platform name wins so callers (and tests) can reason about a
 * Windows path on a Linux host and the other way round: `win32` uses the
 * Windows rules, `linux` and `darwin` the POSIX ones, and anything else falls
 * back to the path module of the host.
 */
function pathApiFor(platform) {
  if (platform === 'win32') return path.win32;
  if (platform === 'linux' || platform === 'darwin') return path.posix;
  return path;
}

function normalizePathForComparison(input, platform = process.platform) {
  if (!input) return '';
  const cacheKey = `${platform}:${String(input)}`;
  const cached = normalizedPathCache.get(cacheKey);
  const now = normalizedPathNow();
  if (cached && now - cached.timestamp < normalizedPathTtlMs) {
    if (cached.exists) return cached.value;
    try {
      fs.lstatSync(String(input));
      // The path appeared since the last miss: recompute the real path.
    } catch {
      return cached.value;
    }
  }
  const pathApi = pathApiFor(platform);
  let value = pathApi.resolve(String(input));
  let stat = null;
  try {
    stat = fs.lstatSync(String(input));
    const realpath = fs.realpathSync.native || fs.realpathSync;
    value = realpath(value);
  } catch {
    // Keep the lexical path for missing files and synthetic Windows paths.
  }
  if (platform === 'win32') value = value.replace(/\//g, '\\').toLowerCase();
  normalizedPathCache.set(cacheKey, { value, exists: Boolean(stat), mtimeMs: stat?.mtimeMs, timestamp: now });
  if (normalizedPathCache.size > 1024) normalizedPathCache.delete(normalizedPathCache.keys().next().value);
  return value;
}

function isSameOrChildPath(parentDir, targetPath, platform = process.platform) {
  const pathApi = pathApiFor(platform);
  const parent = normalizePathForComparison(parentDir, platform);
  const target = normalizePathForComparison(targetPath, platform);
  const rel = pathApi.relative(parent, target);
  return rel === '' || (!rel.startsWith('..') && !pathApi.isAbsolute(rel));
}

function isEscapingRelative(rel) {
  return rel === '' || rel.startsWith('..') || path.isAbsolute(rel);
}

function realpathOrNull(target) {
  try {
    const realpath = fs.realpathSync.native || fs.realpathSync;
    return realpath(target);
  } catch {
    return null;
  }
}

/** Real path of a path whose last segments may not exist on disk yet. */
function realpathWithMissingLeaf(target) {
  const direct = realpathOrNull(target);
  if (direct) return direct;
  const segments = [];
  let current = path.resolve(target);
  while (current !== path.dirname(current)) {
    segments.unshift(path.basename(current));
    current = path.dirname(current);
    const resolved = realpathOrNull(current);
    if (resolved) return path.join(resolved, ...segments);
  }
  return null;
}

/**
 * Repository relative path of a file.
 *
 * The lexical paths are compared first so symlinked workspaces keep the
 * workspace visible path (`link2/f.txt`). When the lexical comparison escapes
 * the repository the real paths are used as a fallback. A path that escapes
 * under both comparisons is rejected with `null` so callers never hand an
 * out-of-repository path to git.
 */
function repoRelativePath(repoRoot, targetPath) {
  const root = path.resolve(repoRoot);
  const target = path.resolve(targetPath);
  const lexical = path.relative(root, target);
  if (!isEscapingRelative(lexical)) return normalizeRel(lexical);
  const realRoot = realpathOrNull(root);
  const realTarget = realpathWithMissingLeaf(target);
  if (realRoot && realTarget) {
    const real = path.relative(realRoot, realTarget);
    if (!isEscapingRelative(real)) return normalizeRel(real);
  }
  return null;
}

module.exports = {
  getConfig,
  toPosix,
  normalizeRel,
  debounce,
  escapeHtml,
  getNonce,
  shortSha,
  formatDate,
  relativeTime,
  normalizePathForComparison,
  isSameOrChildPath,
  repoRelativePath,
  setNormalizedPathCacheOptions,
};
