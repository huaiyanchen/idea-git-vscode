'use strict';

const path = require('path');
const { normalizePathForComparison, normalizeRel } = require('../util');

const ROOT_COLORS = ['#35a7a0', '#db9a3d', '#af62d4', '#28a5b8', '#d95478', '#4385db', '#ca7738', '#73b36a', '#c04e6c', '#526be0', '#c573ad', '#35a98e', '#d2a45e', '#b454d9', '#5eaaa5', '#d57383'];

function rootHash(root) {
  let hash = 2166136261;
  for (const char of normalizePathForComparison(root)) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return hash >>> 0;
}

function relativeSegments(root, workspaceFolders) {
  const workspace = workspaceFolders.find((folder) => {
    const relative = path.relative(path.resolve(folder), path.resolve(root));
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  });
  return workspace ? normalizeRel(path.relative(workspace, root)).split('/').filter(Boolean) : null;
}

function updateRepoPresentation(repos, workspaceFolders = []) {
  const groups = new Map();
  for (const repo of repos) {
    if (!groups.has(repo.name)) groups.set(repo.name, []);
    groups.get(repo.name).push(repo);
  }
  for (const group of groups.values()) {
    const ordered = group.length > 1 ? [...group].sort((a, b) => normalizePathForComparison(a.root).localeCompare(normalizePathForComparison(b.root))) : group;
    const candidates = new Map(ordered.map((repo) => [repo, candidatesFor(repo, workspaceFolders).filter((candidate) => candidate.split('/').length >= 2)]));
    const usedNames = new Set();
    for (const repo of ordered) {
      repo.displayName = repo.name;
      if (group.length > 1) {
        const candidatesForRepo = candidates.get(repo);
        repo.displayName = candidatesForRepo.find((candidate) => !usedNames.has(candidate) && !ordered.some((other) => other !== repo && candidates.get(other).includes(candidate))) || candidatesForRepo.find((candidate) => !usedNames.has(candidate)) || normalizeRel(repo.root);
      }
      usedNames.add(repo.displayName);
    }
  }
  const usedColors = new Set();
  for (const repo of [...repos].sort((a, b) => normalizePathForComparison(a.root).localeCompare(normalizePathForComparison(b.root)))) {
    let colorIndex = rootHash(repo.root) % ROOT_COLORS.length;
    let guard = 0;
    while (usedColors.has(ROOT_COLORS[colorIndex]) && guard < ROOT_COLORS.length) {
      colorIndex = (colorIndex + 1) % ROOT_COLORS.length;
      guard += 1;
    }
    if (usedColors.size < ROOT_COLORS.length) repo.rootColor = ROOT_COLORS[colorIndex];
    else {
      const hash = rootHash(repo.root);
      let color = `hsl(${hash % 360} 65% 55%)`;
      for (let attempt = 0; usedColors.has(color) && attempt < 360; attempt += 1) color = `hsl(${(hash + attempt) % 360} 65% 55%)`;
      repo.rootColor = color;
    }
    usedColors.add(repo.rootColor);
  }
}

function candidatesFor(repo, workspaceFolders) {
  const relative = relativeSegments(repo.root, workspaceFolders);
  const absolute = normalizeRel(repo.root).split('/').filter(Boolean);
  // Shortest suffix first, so a clash only costs one extra leading segment.
  const candidates = [relative, absolute].flatMap((segments) => {
    if (!segments) return [];
    return segments.map((_part, index) => segments.slice(index).join('/')).reverse();
  });
  return Array.from(new Set(candidates));
}

module.exports = { updateRepoPresentation, ROOT_COLORS };
