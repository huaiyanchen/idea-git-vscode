'use strict';

const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const normalizedPathCache = new Map();
const NORMALIZED_PATH_TTL_MS = 2000;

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

function normalizePathForComparison(input, platform = process.platform) {
  if (!input) return '';
  const cacheKey = `${platform}:${String(input)}`;
  const cached = normalizedPathCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < NORMALIZED_PATH_TTL_MS) {
    try {
      const stat = fs.lstatSync(String(input));
      if (cached.exists && cached.mtimeMs === stat.mtimeMs) return cached.value;
    } catch {
      if (!cached.exists) return cached.value;
    }
  }
  const pathApi = platform === 'win32' ? path.win32 : path;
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
  normalizedPathCache.set(cacheKey, { value, exists: Boolean(stat), mtimeMs: stat?.mtimeMs, timestamp: Date.now() });
  if (normalizedPathCache.size > 1024) normalizedPathCache.delete(normalizedPathCache.keys().next().value);
  return value;
}

function isSameOrChildPath(parentDir, targetPath, platform = process.platform) {
  const pathApi = platform === 'win32' ? path.win32 : path;
  const parent = normalizePathForComparison(parentDir, platform);
  const target = normalizePathForComparison(targetPath, platform);
  const rel = pathApi.relative(parent, target);
  return rel === '' || (!rel.startsWith('..') && !pathApi.isAbsolute(rel));
}

function repoRelativePath(repoRoot, targetPath) {
  const normalizedRoot = normalizePathForComparison(repoRoot);
  const normalizedTarget = normalizePathForComparison(targetPath);
  return normalizeRel(path.relative(normalizedRoot, normalizedTarget));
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
};
