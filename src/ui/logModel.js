'use strict';

const { getMessages } = require('../i18n');

function tabKey(repo, branch, filter = {}) {
  const summary = { ...filter };
  delete summary.maxCount;
  delete summary.skip;
  return `${repo.root}::${branch}::${JSON.stringify(summary)}`;
}

function smartDate(value, now = new Date(), locale = null) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const messages = getMessages(locale);
  if (day === start) return `${messages.logDateToday} ${time}`;
  if (day === start - 86400000) return `${messages.logDateYesterday} ${time}`;
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${time}`;
}


/** Numeric score of a tag's version shape, or null when the tag is not version-shaped. */
function versionScore(name) {
  const parts = String(name || '').replace(/^v/i, '').split(/[.-]/);
  if (!parts.length || parts.some((p) => !/^\d+$/.test(p))) return null;
  return parts.map(Number);
}

/**
 * Sort tags newest first. Numeric segments compare as numbers (v1.10 > v1.9,
 * unlike plain text where "1.10" sorts before "1.9"), and tags that are not
 * version-shaped (stable, beta, release-2024-12) sort after version-shaped ones
 * so release tags stay at the top of the list.
 */
function tagVersionCompare(a, b) {
  const sa = versionScore(a);
  const sb = versionScore(b);
  if (sa && sb) {
    const len = Math.max(sa.length, sb.length);
    for (let i = 0; i < len; i += 1) {
      const x = sa[i] || 0;
      const y = sb[i] || 0;
      if (x !== y) return y - x;
    }
    return 0;
  }
  if (sa) return -1;
  if (sb) return 1;
  return String(b || '').localeCompare(String(a || ''));
}

function aggregateRefs(repos, isFavorite) {
  const groups = [{ title: 'HEAD', kind: 'scope', items: [] }];
  const favorites = [];
  const local = [];
  const remotes = new Map();
  const tags = [];
  for (const repo of repos) {
    const decorate = (item, kind) => ({
      ...item,
      kind,
      repoRoot: repo.root,
      repoName: repo.displayName || repo.name,
      repoColor: repo.rootColor,
      filterVal: `${repo.root}::${item.name}`,
      favorite: isFavorite(repo.root, item.name),
    });
    const currentLocal = (repo.state.refs.local || []).find((r) => r.name === repo.state.branch);
    local.push({
      ...decorate({
        name: repo.state.branch || 'HEAD',
        isCurrent: true,
        ahead: Number(repo.state.ahead) || 0,
        behind: Number(repo.state.behind) || 0,
        gone: Boolean(currentLocal && currentLocal.gone),
      }, 'head'),
      filterVal: `${repo.root}::__CURRENT__`,
    });
    for (const ref of repo.state.refs.local || []) {
      const item = decorate(ref, 'local');
      local.push(item);
      if (item.favorite) favorites.push(item);
    }
    for (const ref of repo.state.refs.remote || []) {
      const item = decorate(ref, 'remote');
      const remoteName = ref.name.split('/')[0] || 'remote';
      if (!remotes.has(remoteName)) remotes.set(remoteName, []);
      remotes.get(remoteName).push(item);
      if (item.favorite) favorites.push(item);
    }
    for (const ref of repo.state.refs.tags || []) tags.push(decorate(ref, 'tag'));
  }
  const byName = (a, b) => Number(b.favorite) - Number(a.favorite) || a.name.localeCompare(b.name) || a.repoName.localeCompare(b.repoName);
  groups[0].items = local.filter((x) => x.kind === 'head');
  groups.push({ title: 'Favorites', kind: 'favorite', items: favorites.sort(byName) });
  groups.push({ title: 'Local', kind: 'local', items: local.filter((x) => x.kind !== 'head').sort(byName) });
  for (const [name, items] of remotes) groups.push({ title: `Remote / ${name}`, kind: 'remote', items: items.sort(byName) });
  groups.push({ title: 'Tags', kind: 'tag', items: tags.sort((a, b) => tagVersionCompare(a.name, b.name) || byName(a, b)) });
  return groups;
}

function buildDirectoryTree(files) {
  const root = { label: '', path: '', children: [], files: [] };
  for (const file of files) {
    const parts = file.path.split('/');
    let node = root;
    let prefix = '';
    for (const part of parts.slice(0, -1)) {
      prefix = prefix ? `${prefix}/${part}` : part;
      let child = node.children.find((x) => x.label === part);
      if (!child) {
        child = { label: part, path: prefix, children: [], files: [] };
        node.children.push(child);
      }
      node = child;
    }
    node.files.push(file);
  }
  const sort = (node) => {
    node.children.sort((a, b) => a.label.localeCompare(b.label));
    node.files.sort((a, b) => a.path.localeCompare(b.path));
    node.children.forEach(sort);
  };
  sort(root);
  return root;
}

function computeGraph(commits) {
  let active = [];
  const positions = new Map(commits.map((c, i) => [`${c.repoRoot || ''}:${c.sha}`, i]));
  return commits.map((commit, index) => {
    const key = `${commit.repoRoot || ''}:${commit.sha}`;
    const found = active.map((x, i) => x && x.key === key ? i : -1).filter((i) => i >= 0);
    // Every lane is taken: the commit opens a new lane instead of overwriting
    // an existing one (which used to drop the first branch from the graph).
    const freeLane = active.findIndex((x) => !x);
    const lane = found.length ? found[0] : (freeLane < 0 ? active.length : freeLane);
    const before = active.slice();
    if (!active.length) active = [];
    while (active.length <= lane) active.push(null);
    const next = active.map((x, i) => found.includes(i) ? null : x);
    const edges = [];
    before.forEach((item, i) => {
      if (item && !found.includes(i)) edges.push({ from: i, to: i, color: item.color, top: true });
    });
    const parents = commit.parents || [];
    parents.forEach((parent, parentIndex) => {
      const parentKey = `${commit.repoRoot || ''}:${parent}`;
      const freeLane = next.findIndex((x) => !x);
      const targetLane = parentIndex === 0 ? lane : (freeLane < 0 ? next.length : freeLane);
      const existing = next.findIndex((x) => x && x.key === parentKey);
      const to = existing >= 0 ? existing : targetLane;
      while (next.length <= to) next.push(null);
      if (existing < 0) next[to] = { key: parentKey, color: (lane + parentIndex) % 8 };
      const distance = (positions.get(parentKey) ?? index + 1) - index;
      edges.push({ from: lane, to, color: (lane + parentIndex) % 8, bottom: true, long: distance > 20 });
    });
    active = next;
    return { lane, lanes: Math.max(1, before.length, next.length, lane + 1), edges, isMerge: parents.length > 1 };
  });
}

module.exports = { tabKey, smartDate, tagVersionCompare, aggregateRefs, buildDirectoryTree, computeGraph };
