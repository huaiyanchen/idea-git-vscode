'use strict';

const fs = require('fs');
const path = require('path');
const vscode = require('vscode');
const actions = require('../git/actions');
const { scanBeforeCommitIssues } = require('../git/parsers');
const { generateCommitMessage } = require('../ai/commitMessage');
const { getMessages, getLocale } = require('../i18n');
const { getConfig, getNonce, normalizeRel, shortSha } = require('../util');
const { DEFAULT_CL_ID } = require('../context');
const shelf = require('../git/shelf');

const DEFAULT_OPTS = {
  groupBy: {
    repository: true,
    module: true,
    directory: true,
    compactDirectories: true,
  },
  showIgnored: false,
  includeUntracked: true,
  runHooks: true,
  signoff: false,
  author: '',
  stagingArea: false,
  doubleClickDiff: true,
  beforeCommitChecks: true,
  reformatCode: false,
  organizeImports: false,
};

function mergeOpts(saved = {}) {
  return {
    ...DEFAULT_OPTS,
    ...saved,
    groupBy: {
      ...DEFAULT_OPTS.groupBy,
      ...(saved.groupBy || {}),
    },
  };
}

/** Turn an arbitrary shelf name into a safe file name for patch exports. */
function sanitizeFileName(name) {
  const cleaned = String(name || 'shelf')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[\r\n\t]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^\.+/, '')
    .replace(/_+/g, '_');
  return cleaned || 'shelf';
}
function compactDirectoryChains(nodes) {
  return nodes.map((node) => {
    const cloned = {
      ...node,
      children: compactDirectoryChains(node.children || []),
      files: node.files || [],
    };
    while (
      cloned.kind === 'dir' &&
      cloned.files.length === 0 &&
      cloned.children.length === 1 &&
      cloned.children[0].kind === 'dir'
    ) {
      const child = cloned.children[0];
      cloned.label = `${cloned.label}/${child.label}`;
      cloned.key = child.key;
      cloned.children = child.children;
      cloned.files = child.files;
    }
    return cloned;
  });
}

function buildTreeForFiles(files, groupBy, multiRepo) {
  if (!files.length) return { nodes: [], flatFiles: [] };
  const useRepo = groupBy.repository && multiRepo;
  const useMod = groupBy.module;
  const useDir = groupBy.directory;

  if (!useRepo && !useMod && !useDir) {
    const sorted = files.slice().sort((a, b) => a.name.localeCompare(b.name) || a.relPath.localeCompare(b.relPath));
    return { nodes: [], flatFiles: sorted };
  }

  const rootNodes = [];
  const findOrMake = (arr, key, kind, label, repoColor, repoRoot) => {
    let found = arr.find((n) => n.key === key);
    if (!found) {
      found = { key, kind, label, children: [], files: [], repoColor, repoRoot };
      arr.push(found);
    }
    return found;
  };

  for (const f of files) {
    let container = rootNodes;
    let prefix = `r:${f.repoRoot}`;
    let parentNode = null;

    if (useRepo) {
      parentNode = findOrMake(container, prefix, 'repo', f.repoName, f.repoColor, f.repoRoot);
      container = parentNode.children;
    }

    let consumedPrefix = '';
    if (useMod && f.moduleName && f.moduleName !== f.repoName) {
      prefix += `|m:${f.moduleName}`;
      parentNode = findOrMake(container, prefix, 'module', f.moduleName);
      container = parentNode.children;
      consumedPrefix = `${f.moduleName}/`;
    }

    if (useDir) {
      let relDir = f.dir;
      if (consumedPrefix && relDir.startsWith(consumedPrefix.slice(0, -1))) {
        relDir = relDir.slice(consumedPrefix.slice(0, -1).length).replace(/^\/+/, '');
      }
      if (relDir && relDir !== '.') {
        const segs = relDir.split('/').filter(Boolean);
        let acc = '';
        for (const seg of segs) {
          acc = acc ? `${acc}/${seg}` : seg;
          prefix += `|d:${seg}`;
          parentNode = findOrMake(container, `${prefix}::${acc}`, 'dir', seg);
          container = parentNode.children;
        }
      }
    }

    if (parentNode) parentNode.files.push(f);
    else {
      const rootBucket = findOrMake(rootNodes, `r:${f.repoRoot}|root`, 'repo', f.repoName, f.repoColor, f.repoRoot);
      rootBucket.files.push(f);
    }
  }

  const sortTree = (arr) => {
    arr.sort((a, b) => a.label.localeCompare(b.label));
    for (const n of arr) {
      sortTree(n.children);
      n.files.sort((a, b) => a.name.localeCompare(b.name));
    }
  };
  sortTree(rootNodes);

  const finalNodes = groupBy.compactDirectories ? compactDirectoryChains(rootNodes) : rootNodes;
  return { nodes: finalNodes, flatFiles: [] };
}

/**
 * Pure model builder — reads ONLY repo.state and changelist metadata (ZERO git CLI calls!).
 */
function buildCommitModel(repos, changelists, rawOpts = {}) {
  const opts = mergeOpts(rawOpts);
  const multiRepo = repos.length > 1;
  const groups = [];
  const clState = changelists || {
    activeId: DEFAULT_CL_ID,
    lists: [{ id: DEFAULT_CL_ID, name: 'Changes', comment: '' }],
    assignments: {},
  };

  const mapEntry = (repo, e) => {
    const clean = normalizeRel(e.path).replace(/\/+$/, '');
    const isDirIgnored = e.ignored && e.path.endsWith('/');
    const base = path.basename(clean) || clean;
    const dir = path.dirname(clean);
    return {
      id: `${repo.root}::${clean}`,
      repoRoot: repo.root,
      repoName: repo.displayName || repo.name,
      repoColor: repo.rootColor,
      relPath: clean,
      name: isDirIgnored ? `${base}/` : base,
      dir: dir === '.' ? '' : dir,
      ext: path.extname(base).replace(/^\./, '').toUpperCase().slice(0, 4) || 'FILE',
      status: e.status,
      x: e.x,
      y: e.y,
      staged: Boolean(e.staged),
      unstaged: Boolean(e.unstaged),
      untracked: Boolean(e.untracked),
      ignored: Boolean(e.ignored),
      conflicted: Boolean(e.conflicted),
      moduleName: typeof repo.detectModule === 'function' ? repo.detectModule(clean) : (repo.displayName || repo.name),
    };
  };

  const allMapped = [];
  for (const repo of repos) {
    const entries = (repo.state && repo.state.entries) || [];
    for (const e of entries) allMapped.push(mapEntry(repo, e));
  }

  const conflicts = allMapped.filter((f) => f.conflicted);
  const ignored = opts.showIgnored ? allMapped.filter((f) => f.ignored) : [];
  const untracked = opts.includeUntracked ? allMapped.filter((f) => f.untracked) : [];
  const tracked = allMapped.filter((f) => !f.conflicted && !f.ignored && !f.untracked);

  const pushGroup = (id, title, kind, files, extra = {}) => {
    const built = buildTreeForFiles(files, opts.groupBy, multiRepo);
    groups.push({
      id,
      title,
      kind,
      count: files.length,
      fileIds: files.map((f) => f.id),
      nodes: built.nodes,
      flatFiles: built.flatFiles,
      ...extra,
    });
  };

  if (conflicts.length) {
    pushGroup('conflicts', 'Merge Conflicts', 'conflict', conflicts);
  }

  if (opts.stagingArea) {
    const staged = tracked.filter((f) => f.staged);
    const unstaged = [...tracked.filter((f) => f.unstaged), ...untracked];
    pushGroup('staged', 'Staged', 'staged', staged);
    pushGroup('unstaged', 'Unstaged', 'unstaged', unstaged);
  } else {
    const buckets = new Map();
    for (const cl of clState.lists) buckets.set(cl.id, []);
    for (const f of tracked) {
      const assigned = clState.assignments[f.id];
      const targetId = assigned && buckets.has(assigned) ? assigned : clState.activeId || DEFAULT_CL_ID;
      if (!buckets.has(targetId)) buckets.set(targetId, []);
      buckets.get(targetId).push(f);
    }
    for (const cl of clState.lists) {
      const listFiles = buckets.get(cl.id) || [];
      pushGroup(`cl:${cl.id}`, cl.name, 'changelist', listFiles, {
        changelistId: cl.id,
        active: cl.id === clState.activeId,
        comment: cl.comment || '',
      });
    }
    if (opts.includeUntracked && untracked.length) {
      pushGroup('unversioned', 'Unversioned Files', 'unversioned', untracked);
    }
  }

  if (opts.showIgnored && ignored.length) {
    pushGroup('ignored', 'Ignored Files', 'ignored', ignored);
  }

  const primary = repos[0];
  return {
    groups,
    options: opts,
    changelists: clState.lists,
    activeChangelistId: clState.activeId,
    branch: primary ? primary.state.branch : '',
    operation: primary ? primary.state.operation : 'none',
    repoCount: repos.length,
    i18n: getMessages(),
  };
}

const COMMIT_CLIENT_JS = `
(function initCommitPanel(rootDoc, api) {
  const PENDING_ANCHOR_IDS = { requestHistory: 'historyBtn', requestAmendTargets: 'amendTargetBtn', requestHeadMessage: 'amendCb' };
  const doc = rootDoc || document;
  const vscode = api || (typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : { postMessage() {} });

  const state = {
    model: null,
    i18n: {},
    checked: new Set(),
    known: new Set(),
    open: new Map(),
    selectedId: null,
    amend: false,
    amendTargetSha: '',
    amendTargetLabel: '',
    draft: '',
    aiBusy: false,
    activeTab: 'commit',
    previewDiff: false,
    focusedIndex: 0,
    flatRows: [],
    pendingAnchors: {},
  };

  const VIEW = {
    groups: new Map(),
    nodes: new Map(),
    files: new Map(),
  };

  const treeEl = doc.getElementById('tree');
  const msgEl = doc.getElementById('msg');
  const amendEl = doc.getElementById('amendCb');
  const amendTargetBtn = doc.getElementById('amendTargetBtn');
  const commitBtn = doc.getElementById('commitBtn');
  const commitPushBtn = doc.getElementById('commitPushBtn');
  const aiBtn = doc.getElementById('aiBtn');
  const selBadge = doc.getElementById('selBadge');
  const popoverEl = doc.getElementById('popover');

  const t = (k, fallback) => (state.i18n && state.i18n[k]) || fallback || k;

  function isOpen(key) {
    return state.open.has(key) ? state.open.get(key) : true;
  }

  function collectNodeFileIds(node) {
    const out = (node.files || []).map(f => f.id);
    for (const ch of (node.children || [])) out.push(...collectNodeFileIds(ch));
    return out;
  }

  function syncNewFiles(model) {
    for (const g of model.groups) {
      if (g.kind === 'ignored') continue;
      for (const id of g.fileIds) {
        if (!state.known.has(id)) {
          state.known.add(id);
          if (g.kind !== 'unversioned' || model.options.stagingArea) {
            state.checked.add(id);
          }
        }
      }
    }
  }

  function paintChecks() {
    for (const [fid, rec] of VIEW.files.entries()) {
      if (rec.cb) rec.cb.checked = state.checked.has(fid);
    }
    for (const [, rec] of VIEW.nodes.entries()) {
      if (!rec.cb) continue;
      const hit = rec.fileIds.filter(id => state.checked.has(id)).length;
      rec.cb.checked = hit > 0 && hit === rec.fileIds.length;
      rec.cb.indeterminate = hit > 0 && hit < rec.fileIds.length;
    }
    for (const [, rec] of VIEW.groups.entries()) {
      if (!rec.cb) continue;
      const hit = rec.fileIds.filter(id => state.checked.has(id)).length;
      rec.cb.checked = rec.fileIds.length > 0 && hit === rec.fileIds.length;
      rec.cb.indeterminate = hit > 0 && hit < rec.fileIds.length;
    }
    updateButtons();
  }

  function selectRow(fileId) {
    if (state.selectedId && VIEW.files.has(state.selectedId)) {
      VIEW.files.get(state.selectedId).row.classList.remove('sel');
    }
    state.selectedId = fileId;
    if (fileId && VIEW.files.has(fileId)) {
      VIEW.files.get(fileId).row.classList.add('sel');
    }
  }

  function updateButtons() {
    if (!state.model) return;
    const isStaging = state.model.options.stagingArea;
    if (commitBtn) commitBtn.textContent = isStaging ? t('commitAll', 'Commit All') : t('commit', 'Commit');
    if (commitPushBtn) commitPushBtn.textContent = t('commitAndPush', 'Commit and Push…');
    if (msgEl) {
      msgEl.placeholder = isStaging
        ? t('msgPlaceholderStaging', 'Commit Message — Staged Changes')
        : t('msgPlaceholder', 'Commit Message (Ctrl+Enter)');
    }
    if (amendTargetBtn) {
      amendTargetBtn.disabled = !state.amend;
      amendTargetBtn.textContent = (state.amendTargetLabel || t('lastCommit', 'last commit')) + ' ▾';
    }
    if (selBadge) {
      let checkedInView = 0;
      for (const fid of VIEW.files.keys()) { if (state.checked.has(fid)) checkedInView++; }
      selBadge.textContent = checkedInView > 0 ? t('selectedFiles', '{n} selected').replace('{n}', String(checkedInView)) : '';
    }
  }

  function makeTriCheckbox(fileIds) {
    const cb = doc.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'cb';
    cb.addEventListener('click', (e) => {
      e.stopPropagation();
      const targetChecked = cb.checked;
      for (const id of fileIds) {
        if (targetChecked) state.checked.add(id);
        else state.checked.delete(id);
      }
      paintChecks();
    });
    return cb;
  }

  function extClass(ext) {
    const e = String(ext || '').toUpperCase();
    if (e === 'TS' || e === 'TSX') return 'ext-ts';
    if (e === 'JS' || e === 'JSX' || e === 'MJS') return 'ext-js';
    if (e === 'JAVA' || e === 'KT') return 'ext-java';
    if (e === 'PY') return 'ext-py';
    if (e === 'JSON' || e === 'YML' || e === 'YAML') return 'ext-json';
    if (e === 'MD') return 'ext-md';
    if (e === 'CSS' || e === 'SCSS' || e === 'HTML') return 'ext-web';
    return '';
  }

  function renderFileRow(f, depth, isStaging) {
    const row = doc.createElement('div');
    row.className = 'row file-row' + (state.selectedId === f.id ? ' sel' : '');
    row.dataset.id = f.id;
    row.style.paddingLeft = (depth * 14 + 6) + 'px';

    const slot = doc.createElement('span');
    slot.className = 'caret-slot';
    row.appendChild(slot);

    let cb = null;
    if (!isStaging && !f.ignored) {
      cb = doc.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'cb';
      cb.checked = state.checked.has(f.id);
      cb.addEventListener('click', (e) => {
        e.stopPropagation();
        if (cb.checked) state.checked.add(f.id);
        else state.checked.delete(f.id);
        paintChecks();
      });
      row.appendChild(cb);
    }

    const badge = doc.createElement('span');
    badge.className = 'ext ' + extClass(f.ext);
    badge.textContent = f.ext;
    row.appendChild(badge);

    const name = doc.createElement('span');
    name.className = 'fname st-' + (f.conflicted ? 'U' : f.untracked ? 'untracked' : f.ignored ? 'ignored' : f.status);
    name.textContent = f.name;
    name.title = f.relPath + ' [' + f.x + f.y + ']';
    row.appendChild(name);

    if (!state.model.options.groupBy.directory && f.dir) {
      const dir = doc.createElement('span');
      dir.className = 'fdir';
      dir.textContent = f.dir;
      row.appendChild(dir);
    }

    if (isStaging) {
      const act = doc.createElement('button');
      act.className = 'mini-act';
      act.textContent = f.staged ? '−' : '+';
      act.title = f.staged ? 'Unstage' : 'Stage';
      act.addEventListener('click', (e) => {
        e.stopPropagation();
        vscode.postMessage({ type: f.staged ? 'unstage' : 'stage', files: [f] });
      });
      row.appendChild(act);
    }

    row.addEventListener('click', () => { selectRow(f.id); if (state.previewDiff) vscode.postMessage({ type: 'diff', file: f }); });
    row.addEventListener('dblclick', () => {
      selectRow(f.id);
      vscode.postMessage({ type: state.model.options.doubleClickDiff ? 'diff' : 'open', file: f });
    });
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      selectRow(f.id);
      showFileContextMenu(f, e.clientX || 40, e.clientY || 60);
    });

    VIEW.files.set(f.id, { row, cb, file: f });
    return row;
  }

  function renderNode(node, depth, isStaging) {
    const frag = doc.createElement('div');
    frag.className = 'node-wrap';
    const fileIds = collectNodeFileIds(node);
    const expanded = isOpen(node.key);

    const row = doc.createElement('div');
    row.className = 'row nd';
    row.dataset.key = node.key;
    row.dataset.label = node.label;
    row.style.paddingLeft = (depth * 14 + 6) + 'px';

    const caret = doc.createElement('span');
    caret.className = 'caret-slot';
    caret.textContent = expanded ? '▾' : '▸';
    row.appendChild(caret);

    let cb = null;
    if (!isStaging) {
      cb = makeTriCheckbox(fileIds);
      row.appendChild(cb);
    }

    const ico = doc.createElement('span');
    ico.className = 'nico nico-' + node.kind;
    if (node.kind === 'dir') {
      ico.innerHTML = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M2 4.5C2 3.7 2.7 3 3.5 3h3l1.4 1.5h4.6c.8 0 1.5.7 1.5 1.5v5.5c0 .8-.7 1.5-1.5 1.5h-9C2.7 13 2 12.3 2 11.5v-7z"/></svg>';
    } else if (node.kind === 'repo') {
      ico.style.color = node.repoColor || '';
      ico.title = node.repoRoot || '';
      ico.innerHTML = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><rect x="2.5" y="2.5" width="11" height="11" rx="2"/><line x1="2.5" y1="6.5" x2="13.5" y2="6.5"/></svg>';
    } else {
      ico.innerHTML = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><polygon points="8,2 14,5.5 14,10.5 8,14 2,10.5 2,5.5"/></svg>';
    }
    row.appendChild(ico);

    const lbl = doc.createElement('span');
    lbl.className = 'nlabel';
    lbl.textContent = node.label;
    row.appendChild(lbl);

    const cnt = doc.createElement('span');
    cnt.className = 'cnt';
    cnt.textContent = fileIds.length + ' files';
    row.appendChild(cnt);

    row.addEventListener('click', () => {
      state.open.set(node.key, !expanded);
      render();
    });

    VIEW.nodes.set(node.key, { cb, fileIds });
    row.addEventListener('contextmenu', (e) => { e.preventDefault(); showGroupContextMenu(fileIds.map(id => findModelFile(id)).filter(Boolean), e.clientX, e.clientY); });
    frag.appendChild(row);

    if (expanded) {
      for (const ch of (node.children || [])) frag.appendChild(renderNode(ch, depth + 1, isStaging));
      for (const f of (node.files || [])) frag.appendChild(renderFileRow(f, depth + 1, isStaging));
    }
    return frag;
  }

  function render() {
    if (!treeEl || !state.model || state.activeTab !== 'commit') return;
    const savedScroll = treeEl.scrollTop || 0;
    treeEl.innerHTML = '';
    VIEW.groups.clear();
    VIEW.nodes.clear();
    VIEW.files.clear();

    const isStaging = state.model.options.stagingArea;
    let totalFiles = 0;

    for (const g of state.model.groups) {
      totalFiles += g.count;
      const gKey = 'g:' + g.id;
      const expanded = isOpen(gKey);

      const hdr = doc.createElement('div');
      hdr.className = 'row grp-hdr' + (g.active ? ' grp-active' : '');
      hdr.dataset.gid = g.id;

      const caret = doc.createElement('span');
      caret.className = 'caret-slot';
      caret.textContent = expanded ? '▾' : '▸';
      hdr.appendChild(caret);

      let cb = null;
      if (!isStaging && g.kind !== 'ignored') {
        cb = makeTriCheckbox(g.fileIds);
        hdr.appendChild(cb);
      }

      const title = doc.createElement('span');
      title.className = 'gtitle';
      title.textContent = g.title + (g.active && state.model.changelists.length > 1 ? ' (' + t('activeTag', 'Active') + ')' : '');
      hdr.appendChild(title);

      const cnt = doc.createElement('span');
      cnt.className = 'cnt grp-cnt';
      cnt.textContent = g.count + ' files';
      hdr.appendChild(cnt);

      hdr.addEventListener('click', () => {
        state.open.set(gKey, !expanded);
        render();
      });

      VIEW.groups.set(g.id, { cb, fileIds: g.fileIds });
      hdr.addEventListener('contextmenu', (e) => { e.preventDefault(); showGroupContextMenu(g.fileIds.map(id => findModelFile(id)).filter(Boolean), e.clientX, e.clientY); });
      treeEl.appendChild(hdr);

      if (expanded) {
        for (const n of (g.nodes || [])) treeEl.appendChild(renderNode(n, 1, isStaging));
        for (const f of (g.flatFiles || [])) treeEl.appendChild(renderFileRow(f, 1, isStaging));
      }
    }

    if (totalFiles === 0) {
      const empty = doc.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = t('emptyTree', 'No local changes to commit');
      treeEl.appendChild(empty);
    }

    paintChecks();
    treeEl.scrollTop = savedScroll;
  }

  function findModelFile(id) { for (const rec of VIEW.files.values()) if (rec.file.id === id) return rec.file; for (const g of state.model.groups) { const scan = nodes => { for (const n of nodes || []) { for (const f of n.files || []) if (f.id === id) return f; const hit = scan(n.children); if (hit) return hit; } }; const hit = scan(g.nodes); if (hit) return hit; for (const f of g.flatFiles || []) if (f.id === id) return f; } return null; }
  function showGroupContextMenu(files, x, y) { showPopover([{label:t('ctxCommitSelected','Commit Selected'),onClick:()=>{state.checked=new Set(files.map(f=>f.id));paintChecks();if(msgEl)msgEl.focus()}},{label:t('ctxRollback'),onClick:()=>vscode.postMessage({type:'rollback',files})},{label:t('ctxShelve'),onClick:()=>vscode.postMessage({type:'shelve',files})},{label:t('ctxMoveChangelist'),onClick:()=>vscode.postMessage({type:'moveManyChangelist',files})},{label:t('newChangelist'),onClick:()=>vscode.postMessage({type:'newChangelist'})},{sep:true},{label:t('expandAll'),onClick:()=>{state.open.clear();render()}},{label:t('collapseAll'),onClick:()=>{for(const k of VIEW.nodes.keys())state.open.set(k,false);render()}}],x,y); }
  let popoverAnchor = null;

  function closePopover() {
    popoverAnchor = null;
    if (popoverEl) { popoverEl.style.display = 'none'; popoverEl.innerHTML = ''; }
  }

  /** Viewport size with a safe fallback for the fake DOM used by the tests. */
  function viewportSize() {
    const w = (typeof window !== 'undefined' && window.innerWidth) || 0;
    const h = (typeof window !== 'undefined' && window.innerHeight) || 0;
    return { w: w || 1024, h: h || 768 };
  }

  function rectSnapshot(r) {
    if (!r) return null;
    const num = (v) => (typeof v === 'number' && isFinite(v) ? v : 0);
    const top = num(r.top);
    const left = num(r.left);
    const width = num(r.width);
    const height = num(r.height);
    return {
      top,
      left,
      width,
      height,
      bottom: typeof r.bottom === 'number' && isFinite(r.bottom) ? r.bottom : top + height,
      right: typeof r.right === 'number' && isFinite(r.right) ? r.right : left + width,
    };
  }

  function anchorFor(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return null;
    return rectSnapshot(el.getBoundingClientRect());
  }

  /**
   * Place an open popover next to its trigger button: below it when there is
   * room, above it otherwise, and always inside the viewport horizontally.
   */
  function positionPopover(anchor) {
    if (!popoverEl) return null;
    const { w: vw, h: vh } = viewportSize();
    const gap = 4;
    const margin = 4;
    let box;
    try {
      box = rectSnapshot(popoverEl.getBoundingClientRect());
    } catch (_) {
      box = null;
    }
    const width = box && box.width ? box.width : Math.min(240, Math.max(0, vw - margin * 2));
    const height = box && box.height ? box.height : 0;
    const below = vh - anchor.bottom - gap - margin;
    const above = anchor.top - gap - margin;
    const dropUp = height > below && above > below;
    const top = dropUp ? Math.max(margin, anchor.top - gap - height) : Math.min(anchor.bottom + gap, vh - height - margin);
    const left = Math.max(margin, Math.min(anchor.left, vw - width - margin));
    popoverEl.style.left = left + 'px';
    popoverEl.style.top = Math.max(margin, top) + 'px';
    return { left, top: Math.max(margin, top), width, height, dropUp };
  }

  /**
   * Render a menu. With an anchorRect the menu follows the trigger button;
   * with plain x/y coordinates it is used as a context menu at the pointer.
   */
  function showPopover(items, x, y, anchorRect) {
    if (!popoverEl) return;
    const anchor = anchorRect ? rectSnapshot(anchorRect) : null;
    popoverAnchor = anchor;
    popoverEl.innerHTML = '';
    for (const it of items) {
      if (it.sep) {
        const s = doc.createElement('div');
        s.className = 'pop-sep';
        if (it.label) s.textContent = it.label;
        popoverEl.appendChild(s);
        continue;
      }
      const el = doc.createElement('div');
      el.className = 'pop-item';
      el.textContent = (it.checked !== undefined ? (it.checked ? '✓ ' : '   ') : '') + it.label;
      if (anchor) { el.title = it.label; el.setAttribute('aria-label', it.label); }
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        closePopover();
        if (it.onClick) it.onClick();
      });
      popoverEl.appendChild(el);
    }
    popoverEl.style.display = 'block';
    if (anchor) {
      positionPopover(anchor);
      return;
    }
    const rect = popoverEl.getBoundingClientRect();
    const { w: vw, h: vh } = viewportSize();
    popoverEl.style.left = Math.max(4, Math.min(x, vw - rect.width - 4)) + 'px';
    popoverEl.style.top = Math.max(4, Math.min(y, vh - rect.height - 4)) + 'px';
  }

  /** Work out where the answered request should be anchored, without a stale rect. */
  function resolveAnchor(sentAnchor, hostAnchor, id) {
    if (sentAnchor) return sentAnchor;
    const el = doc.getElementById(id);
    if (el) {
      const rect = anchorFor(el);
      if (rect) return rect;
    }
    return hostAnchor ? rectSnapshot(hostAnchor) : null;
  }

  /** Send a request that opens an anchored popover once the host answers. */
  function postAnchoredRequest(type, el) {
    const anchor = anchorFor(el);
    if (anchor) state.pendingAnchors[type] = anchor;
    vscode.postMessage({ type, anchor });
  }

  function takePendingAnchor(type, hostAnchor) {
    const anchor = state.pendingAnchors[type] || null;
    delete state.pendingAnchors[type];
    return resolveAnchor(anchor, hostAnchor, PENDING_ANCHOR_IDS[type]);
  }

  function showFileContextMenu(f, x, y) {
    showPopover([
      { label: t('ctxShowDiff'), onClick: () => vscode.postMessage({ type: 'diff', file: f }) },
      { label: t('ctxOpenFile'), onClick: () => vscode.postMessage({ type: 'open', file: f }) },
      { label: t('ctxPartialCommit'), onClick: () => vscode.postMessage({ type: 'partialCommit', file: f }) },
      { sep: true },
      { label: t('ctxMoveChangelist'), onClick: () => vscode.postMessage({ type: 'moveChangelist', file: f }) },
      { label: t('ctxShowHistory'), onClick: () => vscode.postMessage({ type: 'history', file: f }) },
      { label: t('ctxRollback'), onClick: () => vscode.postMessage({ type: 'rollback', files: [f] }) },
      { label: t('ctxShelve'), onClick: () => vscode.postMessage({ type: 'shelve', files: [f] }) },
      { label: t('ctxCreatePatch'), onClick: () => vscode.postMessage({ type: 'createPatch', files: [f] }) },
      { sep: true },
      f.untracked
        ? { label: t('ctxAddToVcs'), onClick: () => vscode.postMessage({ type: 'stage', files: [f] }) }
        : { label: t('ctxAddToGitignore'), onClick: () => vscode.postMessage({ type: 'gitignore', files: [f] }) },
      { label: t('ctxCopyRelPath'), onClick: () => vscode.postMessage({ type: 'copyPath', text: f.relPath }) },
    ], x, y);
  }

  function showOptionsMenu() {
    const o = state.model ? state.model.options : {};
    const gb = o.groupBy || {};
    const toggle = (key) => vscode.postMessage({ type: 'toggleOption', key });
    showPopover([
      { sep: true, label: t('secGroupBy') },
      { label: t('optDirectory'), checked: !!gb.directory, onClick: () => toggle('groupBy.directory') },
      { label: t('optRepository'), checked: !!gb.repository, onClick: () => toggle('groupBy.repository') },
      { label: t('optModule'), checked: !!gb.module, onClick: () => toggle('groupBy.module') },
      { label: t('optCompactDirs'), checked: !!gb.compactDirectories, onClick: () => toggle('groupBy.compactDirectories') },
      { sep: true, label: t('secShow') },
      { label: t('optIgnored'), checked: !!o.showIgnored, onClick: () => toggle('showIgnored') },
      { label: t('optUnversioned'), checked: !!o.includeUntracked, onClick: () => toggle('includeUntracked') },
      { sep: true, label: t('secCommitOpts') },
      { label: t('optBeforeChecks'), checked: !!o.beforeCommitChecks, onClick: () => toggle('beforeCommitChecks') },
      { label:t('optReformatCode','Reformat Code'),checked:!!o.reformatCode,onClick:()=>toggle('reformatCode') },
      { label:t('optOrganizeImports','Organize Imports'),checked:!!o.organizeImports,onClick:()=>toggle('organizeImports') },
      { label: t('optRunHooks'), checked: !!o.runHooks, onClick: () => toggle('runHooks') },
      { label: t('optSignoff'), checked: !!o.signoff, onClick: () => toggle('signoff') },
      { label: t('optSetAuthor') + (o.author ? ' (' + o.author + ')' : ''), onClick: () => vscode.postMessage({ type: 'promptAuthor' }) },
      { label: t('optStagingArea'), checked: !!o.stagingArea, onClick: () => toggle('stagingArea') },
      { label: t('optDoubleClickDiff'), checked: !!o.doubleClickDiff, onClick: () => toggle('doubleClickDiff') },
    ], 70, 32, anchorFor(doc.getElementById('btnOpts')));
  }

  function getCheckedFiles() {
    const out = [];
    for (const [fid, rec] of VIEW.files.entries()) {
      if (state.checked.has(fid)) out.push(rec.file);
    }
    return out;
  }

  function triggerCommit(andPush) {
    vscode.postMessage({
      type: andPush ? 'commitAndPush' : 'commit',
      message: msgEl ? msgEl.value : '',
      files: getCheckedFiles(),
      amend: state.amend,
      amendTargetSha: state.amend ? state.amendTargetSha : '',
    });
  }

  const bindClick = (id, fn) => { const el = doc.getElementById(id); if (el) el.addEventListener('click', fn); };
  bindClick('btnRefresh', () => vscode.postMessage({ type: 'refresh' }));
  bindClick('btnNewCl', () => vscode.postMessage({ type: 'newChangelist' }));
  bindClick('btnRollback', () => vscode.postMessage({ type: 'rollback', files: getCheckedFiles() }));
  bindClick('btnShelve', () => vscode.postMessage({ type: 'shelve', files: getCheckedFiles() }));
  bindClick('btnDiff', () => {
    const rec = state.selectedId ? VIEW.files.get(state.selectedId) : null;
    if (rec) vscode.postMessage({ type: 'diff', file: rec.file });
  });
  bindClick('btnExpand', () => { state.open.clear(); render(); });
  bindClick('btnCollapse', () => { for (const k of VIEW.nodes.keys()) state.open.set(k, false); render(); });
  bindClick('btnPreview',()=>{state.previewDiff=!state.previewDiff;doc.getElementById('btnPreview').classList.toggle('on',state.previewDiff)});
  bindClick('btnOpts', (e) => { e.stopPropagation(); showOptionsMenu(); });
  bindClick('historyBtn', (e) => { e.stopPropagation(); postAnchoredRequest('requestHistory', e.currentTarget || doc.getElementById('historyBtn')); });
  bindClick('aiBtn', (e) => {
    e.stopPropagation();
    if (state.aiBusy) return;
    state.aiBusy = true;
    if (aiBtn) aiBtn.classList.add('busy');
    vscode.postMessage({ type: 'generateAiMessage', files: getCheckedFiles() });
  });
  bindClick('amendTargetBtn', (e) => {
    e.stopPropagation();
    if (!state.amend) return;
    postAnchoredRequest('requestAmendTargets', e.currentTarget || doc.getElementById('amendTargetBtn'));
  });
  if (amendEl) {
    amendEl.addEventListener('click', () => {
      state.amend = !!amendEl.checked;
      updateButtons();
      if (state.amend && msgEl && !msgEl.value.trim()) {
        postAnchoredRequest('requestHeadMessage', amendEl);
      }
    });
  }
  if (msgEl) {
    msgEl.addEventListener('input', () => {
      state.draft = msgEl.value;
      vscode.postMessage({ type: 'draft', text: state.draft });
    });
    msgEl.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        triggerCommit(!!e.shiftKey);
      }
    });
  }
  bindClick('commitBtn', () => triggerCommit(false));
  bindClick('commitPushBtn', () => triggerCommit(true));
  doc.addEventListener('click', () => closePopover());
  if (doc.addEventListener) {
    doc.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !popoverEl || popoverEl.style.display !== 'block') return;
      e.preventDefault();
      if (typeof e.stopPropagation === 'function') e.stopPropagation();
      closePopover();
    });
  }
  const repositionPopover = () => { if (popoverAnchor) positionPopover(popoverAnchor); };
  if (typeof window !== 'undefined' && window.addEventListener) {
    for (const type of ['resize', 'scroll']) {
      try { window.addEventListener(type, repositionPopover, true); } catch (_) { /* non-bubbling capture unsupported */ }
    }
  }
  bindClick('tabCommit',()=>setTab('commit'));bindClick('tabShelf',()=>setTab('shelf'));
  function setTab(tab){state.activeTab=tab;doc.getElementById('commitContent').style.display=tab==='commit'?'flex':'none';doc.getElementById('shelfContent').style.display=tab==='shelf'?'flex':'none';doc.getElementById('tabCommit').classList.toggle('active',tab==='commit');doc.getElementById('tabShelf').classList.toggle('active',tab==='shelf');if(tab==='shelf'){vscode.postMessage({type:'shelfList'})}else{render();vscode.postMessage({type:'refresh'})}}
  function renderShelf(entries){const el=doc.getElementById('shelfContent');el.innerHTML='';for(const entry of entries||[]){const row=doc.createElement('div');row.className='shelf-entry';const title=doc.createElement('div');title.textContent=entry.name+' · '+(entry.files||[]).length+' files';row.appendChild(title);for(const f of entry.files||[]){const file=doc.createElement('div');file.className='meta';file.textContent=f.status+' '+f.path;row.appendChild(file)}for(const action of [['Diff','shelfDiff'],['Unshelve','shelfUnshelve'],['Unshelve & Remove','shelfUnshelveRemove'],['Create Patch','shelfCreatePatch'],['Drop','shelfDrop']]){const b=doc.createElement('button');b.className='link-btn';b.textContent=t(action[1],action[0]);b.onclick=()=>vscode.postMessage({type:'shelfAction',action:action[0],id:entry.id,repoRoot:entry.repoRoot});row.appendChild(b)}el.appendChild(row)}}
  if(treeEl)treeEl.tabIndex=0;treeEl&&treeEl.addEventListener('keydown',e=>{const ids=[...VIEW.files.keys()];if(!ids.length)return;if(['ArrowDown','ArrowUp'].includes(e.key)){e.preventDefault();state.focusedIndex=Math.max(0,Math.min(ids.length-1,state.focusedIndex+(e.key==='ArrowDown'?1:-1)));selectRow(ids[state.focusedIndex]);if(state.previewDiff)vscode.postMessage({type:'diff',file:VIEW.files.get(ids[state.focusedIndex]).file})}else if(e.key===' '){e.preventDefault();const id=state.selectedId||ids[0];state.checked.has(id)?state.checked.delete(id):state.checked.add(id);paintChecks()}else if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='d'){e.preventDefault();const rec=VIEW.files.get(state.selectedId);if(rec)vscode.postMessage({type:'diff',file:rec.file})}else if(e.key==='F4'){const rec=VIEW.files.get(state.selectedId);if(rec)vscode.postMessage({type:'open',file:rec.file})}else if((e.ctrlKey||e.metaKey)&&e.altKey&&e.key.toLowerCase()==='z'){e.preventDefault();const rec=VIEW.files.get(state.selectedId);if(rec)vscode.postMessage({type:'rollback',files:[rec.file]})}else if(e.key==='ArrowRight'||e.key==='ArrowLeft'){const wraps=treeEl.querySelectorAll('.node-wrap');for(const w of wraps){if(w.contains(VIEW.files.get(state.selectedId)?.row)){const key=w.querySelector('.nd')?.dataset.key;if(key){state.open.set(key,e.key==='ArrowRight');render()}break}}}});

  function onHostMessage(msg) {
    if (!msg) return;
    if (msg.type === 'shelfEntries') { renderShelf(msg.entries); return; }
    if (msg.type === 'model') {
      state.model = msg.model;
      if (msg.model && msg.model.i18n) state.i18n = msg.model.i18n;
      syncNewFiles(msg.model);
      render();
    } else if (msg.type === 'setMessage') {
      if (msgEl && msgEl.value !== msg.text) {
        msgEl.value = msg.text || '';
        state.draft = msgEl.value;
      }
      takePendingAnchor('requestHeadMessage', msg.anchor);
    } else if (msg.type === 'aiResult') {
      state.aiBusy = false;
      if (aiBtn) aiBtn.classList.remove('busy');
      if (msg.text && msgEl) {
        msgEl.value = msg.text;
        state.draft = msg.text;
        msgEl.focus();
      }
    } else if (msg.type === 'focusMessage') {
      if (msgEl) msgEl.focus();
    } else if (msg.type === 'focusFiles') {
      const wanted = new Set(msg.ids || []);
      // "Commit File…" is exclusive, like IDEA: focusing a single file commits
      // that file only, so the other checked files are dropped. A caller that
      // wants to keep them can say so with exclusive: false.
      if (msg.exclusive !== false) state.checked = new Set();
      for (const id of wanted) state.checked.add(id);
      state.known = new Set([...state.known, ...wanted]);
      state.selectedId = wanted.values().next().value || null;
      render();
      const rec = state.selectedId ? VIEW.files.get(state.selectedId) : null;
      if (rec) rec.row.scrollIntoView({ block: 'nearest' });
    } else if (msg.type === 'history') {
      const items = (msg.messages || []).map(m => ({
        label: m,
        onClick: () => { if (msgEl) { msgEl.value = m; state.draft = m; } },
      }));
      showPopover(items.length ? items : [{ label: t('noHistory', 'No history') }], 30, 220, takePendingAnchor('requestHistory', msg.anchor));
    } else if (msg.type === 'amendTargets') {
      const items = (msg.commits || []).map((c, idx) => {
        const sha = idx === 0 ? '' : c.sha;
        return {
          label: (idx === 0 ? '[HEAD] ' : '') + c.short + ' ' + c.subject,
          checked: sha === state.amendTargetSha,
          onClick: () => {
            state.amendTargetSha = sha;
            state.amendTargetLabel = sha ? c.short : '';
            updateButtons();
          },
        };
      });
      showPopover(items.length ? items : [{ label: t('noCommits', 'No commits') }], 40, 220, takePendingAnchor('requestAmendTargets', msg.anchor));
    } else if (msg.type === 'commitDone') {
      if (msgEl) msgEl.value = '';
      state.draft = '';
      state.amend = false;
      state.amendTargetSha = '';
      state.amendTargetLabel = '';
      if (amendEl) amendEl.checked = false;
      updateButtons();
    }
  }

  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('message', (ev) => onHostMessage(ev.data));
  }

  return { state, VIEW, onHostMessage, render, paintChecks, selectRow };
})
`;

class CommitPanelProvider {
  constructor(ctx, onOpenPush) {
    this.ctx = ctx;
    this.onOpenPush = onOpenPush;
    this._view = null;
    this._lastSig = '';
    this._draft = '';
    this._pendingFocusFiles = null;
    this._opts = mergeOpts({
      stagingArea: getConfig('stagingArea', false),
      showIgnored: getConfig('showIgnored', false),
      includeUntracked: getConfig('includeUntracked', true),
      beforeCommitChecks: getConfig('beforeCommitChecks', true),
    });
  }

  resolveWebviewView(webviewView) {
    this._view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = this._renderHtml(getNonce());
    webviewView.webview.onDidReceiveMessage((msg) => this._handleMessage(msg));
    this.refresh(true);
    if (this._pendingFocusFiles) { const files=this._pendingFocusFiles;const options=this._pendingFocusOptions||{};this._pendingFocusFiles=null;this._pendingFocusOptions=null;this.focusFilesForCommit(files, options); }
  }

  focusCommitBox(prefillMessage) {
    if (!this._view) return;
    this._view.show(true);
    if (prefillMessage !== undefined) {
      this._draft = prefillMessage;
      this._view.webview.postMessage({ type: 'setMessage', text: prefillMessage });
    }
    this._view.webview.postMessage({ type: 'focusMessage' });
  }

  async focusFilesForCommit(files, options = {}) {
    if (!this._view) { this._pendingFocusFiles = files; this._pendingFocusOptions = options; return; }
    // Re-read the git state so files that just entered version control are part
    // of the model; the model alone would still use the cached repository state.
    if (typeof this.ctx.refreshAll === 'function') {
      await this.ctx.refreshAll({ showIgnored: this._opts.showIgnored, includeUntracked: this._opts.includeUntracked });
    }
    const ids = [];
    const model = buildCommitModel(this.ctx.repos, this.ctx.getChangelists(), this._opts);
    for (const file of files) {
      const target = normalizeRel(file.relPath).replace(/\/$/, '');
      for (const group of model.groups) {
        ids.push(...group.fileIds.filter((id) => {
          const rel = id.slice(id.indexOf('::') + 2);
          return id.startsWith(`${file.repoRoot}::`) && (rel === target || rel.startsWith(`${target}/`));
        }));
      }
    }
    if (!ids.length) {
      vscode.window.showWarningMessage(getLocale() === 'zh'
        ? '该文件未出现在提交列表中（可能尚未纳入版本控制或已被忽略）。'
        : 'This file does not appear in the commit list (untracked or ignored).');
      return;
    }
    this._view.show(true);
    this.refresh(true);
    this._view.webview.postMessage({ type: 'focusFiles', ids, exclusive: options.exclusive !== false });
    this._view.webview.postMessage({ type: 'focusMessage' });
  }

  async triggerAiGenerateFromCommand() {
    if (!this._view) return;
    this._view.show(true);
    const repo = this.ctx.activeRepo || this.ctx.repos[0];
    if (!repo) return;
    const files = repo.state.entries
      .filter((e) => !e.ignored)
      .map((e) => ({ repoRoot: repo.root, relPath: normalizeRel(e.path), status: e.status, untracked: e.untracked }));
    await this._generateAiForFiles(files);
  }

  refresh(force = false) {
    if (!this._view) return;
    const model = buildCommitModel(this.ctx.repos, this.ctx.getChangelists(), this._opts);
    const sig = JSON.stringify({
      groups: model.groups.map((g) => [g.id, g.fileIds, g.active]),
      branch: model.branch,
      op: model.operation,
      opts: model.options,
      locale: getLocale(),
    });
    if (!force && sig === this._lastSig) return;
    this._lastSig = sig;
    this._view.webview.postMessage({ type: 'model', model });
  }

  async _generateAiForFiles(files) {
    const repo = this.ctx.activeRepo || this.ctx.repos[0];
    if (!repo) {
      this._view?.webview.postMessage({ type: 'aiResult', text: '' });
      return;
    }

    let targetFiles = files && files.length ? files : [];
    if (!targetFiles.length) {
      targetFiles = repo.state.entries
        .filter((e) => !e.ignored)
        .map((e) => ({ repoRoot: repo.root, relPath: normalizeRel(e.path), status: e.status, untracked: e.untracked }));
    }

    if (!targetFiles.length) {
      vscode.window.showInformationMessage(getLocale() === 'zh' ? '当前没有可用于生成提交信息的改动。' : 'No local changes available to generate a commit message.');
      this._view?.webview.postMessage({ type: 'aiResult', text: '' });
      return;
    }

    try {
      const byRepo = groupByRepo(this.ctx, targetFiles);
      const diffParts = [];
      for (const [r, paths] of byRepo) {
        const diff = await r.getWorkingDiff(paths);
        if (diff) diffParts.push(diff);
      }
      // Also include small previews of untracked files so AI understands new files
      for (const f of targetFiles.filter((x) => x.untracked).slice(0, 5)) {
        try {
          const abs = path.join(f.repoRoot, f.relPath);
          const snippet = fs.readFileSync(abs, 'utf8').slice(0, 1500);
          diffParts.push(`--- /dev/null\n+++ b/${f.relPath}\n${snippet}`);
        } catch {
          // skip binary or unreadable
        }
      }

      const res = await generateCommitMessage(targetFiles, diffParts.join('\n'));
      this._draft = res.message;
      this._view?.webview.postMessage({ type: 'aiResult', text: res.message, source: res.source });

      if (res.source === 'local') {
        const hint = getLocale() === 'zh'
          ? '已通过本地语义分析生成提交信息（可在设置中配置 ideaGit.ai.endpoint / apiKey 接入大模型获得更精准结果）。'
          : 'Generated commit message via local diff analyzer (configure ideaGit.ai.endpoint & apiKey or enable an IDE LM for richer AI messages).';
        vscode.window.showInformationMessage(hint);
      }
    } catch (err) {
      this._view?.webview.postMessage({ type: 'aiResult', text: '' });
      vscode.window.showErrorMessage(`AI 生成提交信息失败: ${err.message}`);
    }
  }

  async _handleMessage(msg) {
    if (!msg) return;
    try {
      await this._handleMessageInner(msg);
    } catch (err) {
      vscode.window.showErrorMessage(getLocale() === 'zh'
        ? `IDEA Git 操作失败：${err?.message || err}`
        : `IDEA Git operation failed: ${err?.message || err}`);
    }
  }

  async _handleMessageInner(msg) {
    const repo = this.ctx.activeRepo || this.ctx.repos[0];

    if (msg.type === 'draft') { this._draft = msg.text || ''; return; }
    if (msg.type === 'refresh') { await this.ctx.refreshAll(); this.refresh(true); return; }
    if (msg.type === 'newChangelist') { await vscode.commands.executeCommand('ideaGit.changelistNew'); this.refresh(true); return; }
    if (msg.type === 'generateAiMessage') { await this._generateAiForFiles(msg.files || []); return; }
    if (msg.type === 'toggleOption') {
      const k = msg.key;
      if (k.startsWith('groupBy.')) {
        const sub = k.slice(8);
        this._opts.groupBy[sub] = !this._opts.groupBy[sub];
      } else {
        this._opts[k] = !this._opts[k];
      }
      if (k === 'showIgnored' || k === 'includeUntracked') {
        await this.ctx.refreshAll({ showIgnored: this._opts.showIgnored, includeUntracked: this._opts.includeUntracked });
      }
      this.refresh(true);
      return;
    }
    if (msg.type === 'promptAuthor') {
      const val = await vscode.window.showInputBox({
        prompt: getLocale() === 'zh' ? '指定 Commit Author（格式：Name <email@example.com>，留空恢复默认）' : 'Specify Commit Author (Name <email@example.com>, empty to reset)',
        value: this._opts.author || '',
      });
      if (val !== undefined) { this._opts.author = val.trim(); this.refresh(true); }
      return;
    }
    if (!repo) return;

    if (msg.type === 'requestHistory') {
      const messages = await repo.getRecentCommitMessages(30);
      this._view.webview.postMessage({ type: 'history', messages, anchor: msg.anchor || null });
      return;
    }
    if (msg.type === 'requestHeadMessage') {
      const body = await repo.getCommitBody('HEAD').catch(() => '');
      this._view.webview.postMessage({ type: 'setMessage', text: body, anchor: msg.anchor || null });
      return;
    }
    if (msg.type === 'requestAmendTargets') {
      const commits = await repo.getLog({ branch: 'HEAD', maxCount: 15, graph: false });
      this._view.webview.postMessage({
        type: 'amendTargets',
        commits: commits.map((c) => ({ sha: c.sha, short: shortSha(c.sha), subject: c.subject })),
        anchor: msg.anchor || null,
      });
      return;
    }
    if (msg.type === 'diff' && msg.file) {
      await vscode.commands.executeCommand('ideaGit.diffHead', { repoRoot: msg.file.repoRoot, relPath: msg.file.relPath });
      return;
    }
    if (msg.type === 'open' && msg.file) {
      await vscode.commands.executeCommand('ideaGit.openFile', vscode.Uri.file(path.join(msg.file.repoRoot, msg.file.relPath)));
      return;
    }
    if (msg.type === 'partialCommit' && msg.file) {
      await vscode.commands.executeCommand('ideaGit.commitPartial', { repoRoot: msg.file.repoRoot, relPath: msg.file.relPath });
      return;
    }
    if (msg.type === 'moveChangelist' && msg.file) {
      await vscode.commands.executeCommand('ideaGit.changelistMoveTo', { repoRoot: msg.file.repoRoot, relPath: msg.file.relPath });
      this.refresh(true);
      return;
    }
    if (msg.type === 'history' && msg.file) {
      await vscode.commands.executeCommand('ideaGit.fileHistory', vscode.Uri.file(path.join(msg.file.repoRoot, msg.file.relPath)));
      return;
    }
    if (msg.type === 'copyPath' && msg.text) { await vscode.env.clipboard.writeText(msg.text); return; }
    if (msg.type === 'stage' && msg.files?.length) {
      for (const [r, paths] of groupByRepo(this.ctx, msg.files)) await actions.stageFiles(r, paths);
      return;
    }
    if (msg.type === 'unstage' && msg.files?.length) {
      for (const [r, paths] of groupByRepo(this.ctx, msg.files)) await actions.unstageFiles(r, paths);
      return;
    }
    if (msg.type === 'gitignore' && msg.files?.length) {
      for (const [r, paths] of groupByRepo(this.ctx, msg.files)) await actions.addToGitignore(r, paths);
      return;
    }
    if (msg.type === 'rollback' && msg.files?.length) {
      const ans = await vscode.window.showWarningMessage(
        getLocale() === 'zh' ? `确认 Rollback 这 ${msg.files.length} 个文件的本地改动？` : `Rollback local changes in ${msg.files.length} file(s)?`,
        { modal: true },
        'Rollback',
        'Shelve Backup & Rollback'
      );
      if (!ans) return;
      for (const [r, paths] of groupByRepo(this.ctx, msg.files)) {
        if (ans === 'Shelve Backup & Rollback') {
          await actions.stashPush(r, `Before rollback (${paths.length} files)`, paths);
        } else {
          const entries = msg.files.filter((f) => f.repoRoot === r.root).map((f) => ({ path: f.relPath, untracked: f.untracked }));
          await actions.discardFiles(r, entries);
        }
      }
      return;
    }
    if (msg.type === 'shelve' && msg.files?.length) {
      const name = await vscode.window.showInputBox({ prompt: 'Shelf 名称（可选）', value: `Shelved ${msg.files.length} files` });
      if (name === undefined) return;
      for (const [r, paths] of groupByRepo(this.ctx, msg.files)) {
        const entry = await shelf.shelve(r, name, paths, true, {
          confirm: async (affected) => {
            const answer = await vscode.window.showWarningMessage(
              `Shelve ${affected.length} file(s) from ${r.name}?\n${affected.slice(0, 10).join('\n')}${affected.length > 10 ? '\n…' : ''}`,
              { modal: true },
              'Shelve'
            );
            return answer === 'Shelve';
          },
        });
        if (!entry) return;
      }
      return;
    }
    if (msg.type === 'shelfList') { const entries=[]; for(const r of this.ctx.repos){for(const e of shelf.readEntries(r))entries.push({...e,repoRoot:r.root,files:await shelf.files(r,e.id)})}this._view.webview.postMessage({type:'shelfEntries',entries});return; }
    if (msg.type === 'shelfAction') {
      const r = this.ctx.repos.find(x => x.root === msg.repoRoot);
      if (!r) return;
      const entry = shelf.readEntries(r).find(e => e.id === msg.id);
      if (!entry) { vscode.window.showWarningMessage('Shelf entry not found.'); return; }
      if (msg.action === 'Diff') {
        const text = fs.readFileSync(path.join(shelf.shelfDir(r), entry.patchName), 'utf8');
        const doc = await vscode.workspace.openTextDocument({ content: text, language: 'diff' });
        await vscode.window.showTextDocument(doc, { preview: true });
      } else if (msg.action === 'Unshelve') {
        await shelf.unshelve(r, msg.id, false);
      } else if (msg.action === 'Unshelve & Remove') {
        await shelf.unshelve(r, msg.id, true);
      } else if (msg.action === 'Create Patch') {
        const uri = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(path.join(r.root, `${sanitizeFileName(entry.name || entry.id)}.patch`)) });
        if (uri) fs.copyFileSync(path.join(shelf.shelfDir(r), entry.patchName), uri.fsPath);
      } else if (msg.action === 'Drop') {
        shelf.drop(r, msg.id);
      }
      this._handleMessage({ type: 'shelfList' });
      return;
    }
    if (msg.type === 'moveManyChangelist' && msg.files?.length) {const lists=this.ctx.getChangelists().lists;const pick=await vscode.window.showQuickPick(lists.map(l=>({label:l.name,id:l.id})));if(pick){for(const [r,paths]of groupByRepo(this.ctx,msg.files))this.ctx.moveFilesToChangelist(r.root,paths,pick.id);this.refresh(true)}return; }
    if (msg.type === 'createPatch' && msg.files?.length) {
      await vscode.commands.executeCommand('ideaGit.patchCreate', { files: msg.files });
      return;
    }
    if (msg.type === 'commit' || msg.type === 'commitAndPush') {
      await this._executeCommit(msg);
    }
  }

  async _executeCommit(msg) {
    const message = (msg.message || '').trim();
    if (!message && !msg.amend) {
      vscode.window.showWarningMessage(getLocale() === 'zh' ? '请输入提交说明（Commit Message）。' : 'Please enter a commit message.');
      return;
    }
    const files = msg.files || [];
    if (!this._opts.stagingArea && !files.length && !msg.amend) {
      vscode.window.showWarningMessage(getLocale() === 'zh' ? '请至少勾选一个待提交文件。' : 'Please check at least one file to commit.');
      return;
    }

    if (this._opts.beforeCommitChecks && files.length) {
      const issues = [];
      for (const [r, paths] of groupByRepo(this.ctx, files)) {
        const diff = await r.getWorkingDiff(paths);
        issues.push(...scanBeforeCommitIssues(diff));
      }
      const diagnosticIssues = [];
      for (const file of files) {
        const uri = vscode.Uri.file(path.join(file.repoRoot, file.relPath));
        for (const diagnostic of vscode.languages.getDiagnostics(uri)) {
          if (diagnostic.severity <= vscode.DiagnosticSeverity.Warning) diagnosticIssues.push({ file: file.relPath, diagnostic, uri });
        }
      }
      issues.push(...diagnosticIssues.map((i) => ({ kind: vscode.DiagnosticSeverity[i.diagnostic.severity], file: i.file, text: i.diagnostic.message })));
      if (issues.length) {
        const preview = issues.slice(0, 3).map((i) => `[${i.kind.toUpperCase()}] ${i.file}: ${i.text}`).join('\n');
        const ans = await vscode.window.showWarningMessage(`Before-Commit (${issues.length}):\n${preview}`, { modal: true }, 'Commit Anyway', 'Go to First Issue');
        if (ans === 'Go to First Issue' && diagnosticIssues.length) {
          const first = diagnosticIssues[0];
          const editor = await vscode.window.showTextDocument(first.uri);
          editor.selection = new vscode.Selection(first.diagnostic.range.start, first.diagnostic.range.start);
          editor.revealRange(first.diagnostic.range);
          return;
        }
        if (ans !== 'Commit Anyway') return;
      }
    }

    if (msg.amend && msg.amendTargetSha) {
      const ok = await vscode.window.showWarningMessage(
        `Amend ${shortSha(msg.amendTargetSha)} via fixup + autosquash?`,
        { modal: true },
        'Continue'
      );
      if (ok !== 'Continue') return;
    }

    try {
      if (this._opts.reformatCode || this._opts.organizeImports) {
        const targets = files.map((f) => vscode.Uri.file(path.join(f.repoRoot, f.relPath)));
        await vscode.commands.executeCommand('editor.action.formatDocument.batch', { uris: targets });
        if (this._opts.organizeImports) {
          await vscode.commands.executeCommand('editor.action.organizeImports.batch', { uris: targets });
        }
        // Formatting works on the in-memory documents; persist them so the
        // commit contains the formatted text instead of the stale buffer.
        const docs = await Promise.all(targets.map((uri) => vscode.workspace.openTextDocument(uri).catch(() => null)));
        for (const doc of docs) {
          if (doc && doc.isDirty) await doc.save();
        }
      }
      if (this._opts.stagingArea) {
        const r = this.ctx.activeRepo || this.ctx.repos[0];
        await actions.commitStaged(r, {
          message: message || (await r.getCommitBody('HEAD')),
          amend: Boolean(msg.amend),
          noVerify: !this._opts.runHooks,
          signoff: this._opts.signoff,
          author: this._opts.author,
        });
      } else {
        const byRepo = groupByRepo(this.ctx, files);
        if (byRepo.size === 0 && msg.amend) {
          const r = this.ctx.activeRepo || this.ctx.repos[0];
          await actions.commitChangelist(r, {
            message: message || (await r.getCommitBody('HEAD')),
            files: [],
            amend: true,
            amendTargetSha: msg.amendTargetSha || null,
            noVerify: !this._opts.runHooks,
            signoff: this._opts.signoff,
            author: this._opts.author,
          });
        } else {
          for (const [r, paths] of byRepo) {
            await actions.commitChangelist(r, {
              message: message || (await r.getCommitBody('HEAD')),
              files: paths,
              amend: Boolean(msg.amend),
              amendTargetSha: msg.amendTargetSha || null,
              noVerify: !this._opts.runHooks,
              signoff: this._opts.signoff,
              author: this._opts.author,
            });
          }
        }
      }

      this._view.webview.postMessage({ type: 'commitDone' });
      this._draft = '';
      if (msg.type === 'commitAndPush' || getConfig('pushOnCommit', false)) {
        if (this.onOpenPush) this.onOpenPush();
      } else {
        vscode.window.showInformationMessage(getLocale() === 'zh' ? '提交成功。' : 'Committed successfully.');
      }
    } catch (err) {
      vscode.window.showErrorMessage(`Commit failed: ${err.message}`);
    }
  }

  _renderHtml(nonce) {
    const m = getMessages();
    return `<!DOCTYPE html>
<html lang="${getLocale() === 'zh' ? 'zh-CN' : 'en'}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; height: 100%;
    font-family: var(--vscode-font-family);
    font-size: 12.5px;
    color: var(--vscode-foreground);
    background: var(--vscode-sideBar-background);
    overflow: hidden;
    -webkit-font-smoothing: antialiased;
  }
  .wrap { display: flex; flex-direction: column; height: 100%; }.tabs{display:flex;border-bottom:1px solid var(--vscode-panel-border)}.tabs button{padding:8px 16px;background:none;border:0;border-bottom:2px solid transparent;color:var(--vscode-foreground);cursor:pointer}.tabs button.active{border-bottom-color:#3574f0;color:#3574f0}.commit-content{display:flex;flex-direction:column;flex:1;min-height:0}#shelfContent{display:none;flex-direction:column;overflow:auto;padding:8px}.shelf-entry{padding:8px;border-bottom:1px solid var(--vscode-panel-border)}.preview-toggle.on{color:#3574f0}.nico-repo,.nico-module{color:#3574f0}
  .toolbar {
    display: flex; align-items: center; gap: 2px;
    padding: 5px 8px;
    border-bottom: 1px solid var(--vscode-panel-border);
    background: var(--vscode-sideBar-background);
  }
  .tb-sep { width: 1px; height: 14px; background: var(--vscode-panel-border); margin: 0 3px; opacity: 0.7; }
  .tb-btn {
    display: inline-flex; align-items: center; justify-content: center;
    width: 24px; height: 24px; padding: 0;
    background: transparent; border: none; border-radius: 5px;
    color: var(--vscode-icon-foreground, var(--vscode-foreground));
    cursor: pointer; opacity: 0.85;
    transition: background 0.12s ease, opacity 0.12s ease;
  }
  .tb-btn:hover { background: var(--vscode-toolbar-hoverBackground); opacity: 1; }
  .tb-btn svg { width: 15px; height: 15px; }
  .ai-btn { color: var(--vscode-textLink-foreground, #6897bb); opacity: 0.95; }
  .ai-btn.busy svg { animation: spin 1s linear infinite; }
  @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
  .spacer { flex: 1; }

  #tree { flex: 1; overflow-y: auto; padding: 4px 0; user-select: none; }
  .row {
    display: flex; align-items: center;
    height: 24px;
    margin: 1px 6px;
    padding-right: 8px;
    gap: 5px;
    border-radius: 5px;
    cursor: pointer;
    white-space: nowrap;
    transition: background 0.1s ease;
  }
  .row:hover { background: var(--vscode-list-hoverBackground); }
  .row.sel {
    background: var(--vscode-list-activeSelectionBackground);
    color: var(--vscode-list-activeSelectionForeground);
  }
  .row.sel .ext, .row.sel .fdir, .row.sel .cnt, .row.sel .fname, .row.sel .nico {
    color: var(--vscode-list-activeSelectionForeground) !important;
    border-color: rgba(255,255,255,0.3) !important;
  }
  .grp-hdr {
    height: 26px;
    font-weight: 600;
    font-size: 12px;
    padding-left: 6px;
    margin-top: 3px;
  }
  .grp-active .gtitle { color: var(--vscode-foreground); }
  .caret-slot { width: 14px; flex: 0 0 14px; text-align: center; opacity: 0.65; font-size: 10px; }
  .cb {
    margin: 0; width: 13px; height: 13px; flex: 0 0 auto; cursor: pointer;
    accent-color: var(--vscode-button-background, #3574f0);
  }
  .nico { display: inline-flex; align-items: center; opacity: 0.78; flex: 0 0 14px; }
  .nlabel { overflow: hidden; text-overflow: ellipsis; font-size: 12px; opacity: 0.92; }

  .ext {
    font-size: 9px; font-weight: 600; letter-spacing: 0.2px;
    padding: 1px 4px; border-radius: 3px;
    background: rgba(128,128,128,0.16);
    color: var(--vscode-descriptionForeground);
    flex: 0 0 auto;
  }
  .ext-ts { background: rgba(49, 120, 198, 0.2); color: #5aa6ff; }
  .ext-js { background: rgba(240, 219, 79, 0.18); color: #e5c07b; }
  .ext-java { background: rgba(224, 108, 117, 0.2); color: #e06c75; }
  .ext-py { background: rgba(98, 197, 84, 0.18); color: #7ec699; }
  .ext-json { background: rgba(198, 120, 221, 0.18); color: #c678dd; }
  .ext-md { background: rgba(86, 182, 194, 0.18); color: #56b6c2; }
  .ext-web { background: rgba(209, 154, 102, 0.2); color: #d19a66; }

  .fname { overflow: hidden; text-overflow: ellipsis; min-width: 0; font-size: 12.5px; }
  .st-M { color: var(--vscode-gitDecoration-modifiedResourceForeground, #6897bb); }
  .st-A, .st-R { color: var(--vscode-gitDecoration-addedResourceForeground, #629755); }
  .st-D { color: var(--vscode-gitDecoration-deletedResourceForeground, #888); text-decoration: line-through; }
  .st-untracked { color: var(--vscode-gitDecoration-untrackedResourceForeground, #d1675a); }
  .st-U { color: var(--vscode-gitDecoration-conflictingResourceForeground, #ff5370); font-weight: 600; }
  .st-ignored { color: var(--vscode-gitDecoration-ignoredResourceForeground, #777); }
  .fdir { color: var(--vscode-descriptionForeground); font-size: 11px; margin-left: 4px; opacity: 0.78; overflow: hidden; text-overflow: ellipsis; }
  .cnt {
    margin-left: auto; font-size: 10.5px; font-weight: 500;
    color: var(--vscode-descriptionForeground);
    background: rgba(128,128,128,0.14);
    padding: 0 6px; border-radius: 9px; line-height: 16px;
  }
  .mini-act {
    margin-left: auto; background: transparent; border: 1px solid var(--vscode-panel-border);
    color: inherit; cursor: pointer; border-radius: 4px; padding: 0 6px; line-height: 16px;
  }
  .empty-state {
    padding: 36px 16px; text-align: center;
    color: var(--vscode-descriptionForeground); font-size: 12px; opacity: 0.85;
  }

  .commit-area {
    border-top: 1px solid var(--vscode-panel-border);
    padding: 8px 10px 10px;
    display: flex; flex-direction: column; gap: 7px;
    background: var(--vscode-sideBar-background);
  }
  .amend-bar { display: flex; align-items: center; gap: 6px; font-size: 11.5px; }
  .amend-lbl { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; opacity: 0.9; }
  .link-btn {
    background: transparent; border: none; color: var(--vscode-textLink-foreground);
    cursor: pointer; font-size: 11.5px; padding: 2px 5px; border-radius: 4px;
  }
  .link-btn:hover:not(:disabled) { background: var(--vscode-toolbar-hoverBackground); }
  .link-btn:disabled { opacity: 0.4; cursor: default; }
  #selBadge { font-size: 11px; color: var(--vscode-descriptionForeground); opacity: 0.85; }

  #msg {
    width: 100%; height: 82px; resize: vertical;
    background: var(--vscode-input-background);
    color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, rgba(128,128,128,0.3));
    border-radius: 6px;
    padding: 8px 9px;
    font-family: var(--vscode-editor-font-family);
    font-size: 12px; line-height: 1.45;
    outline: none;
    transition: border-color 0.15s ease, box-shadow 0.15s ease;
  }
  #msg:focus {
    border-color: var(--vscode-focusBorder, #3574f0);
    box-shadow: 0 0 0 1px var(--vscode-focusBorder, #3574f0);
  }

  .btn-row { display: flex; gap: 7px; }
  .btn-primary, .btn-sec {
    flex: 1; border: none; padding: 6px 10px; border-radius: 5px;
    cursor: pointer; font-size: 12px; font-weight: 500;
    transition: filter 0.12s ease, opacity 0.12s ease;
  }
  .btn-primary {
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
  }
  .btn-primary:hover { filter: brightness(1.08); }
  .btn-sec {
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
  }
  .btn-sec:hover { filter: brightness(1.08); }

  #popover {
    display: none; position: fixed; z-index: 99;
    box-sizing: border-box;
    min-width: 210px; width: max-content; max-width: min(480px, calc(100vw - 12px));
    max-height: 290px; overflow-y: auto; overflow-x: hidden;
    background: var(--vscode-menu-background);
    color: var(--vscode-menu-foreground);
    border: 1px solid var(--vscode-menu-border);
    border-radius: 6px;
    box-shadow: 0 8px 24px rgba(0,0,0,0.4);
    padding: 4px;
  }
  .pop-item {
    padding: 5px 10px; border-radius: 4px; cursor: pointer; white-space: nowrap; font-size: 12px;
    overflow: hidden; text-overflow: ellipsis;
  }
  .pop-item:hover {
    background: var(--vscode-menu-selectionBackground);
    color: var(--vscode-menu-selectionForeground);
  }
  .pop-sep {
    border-top: 1px solid var(--vscode-menu-separatorBackground);
    margin: 4px 2px; padding: 4px 8px 1px;
    font-size: 10px; font-weight: 600;
    color: var(--vscode-descriptionForeground);
    text-transform: uppercase; letter-spacing: 0.4px;
  }
</style>
</head>
<body>
<div class="wrap">
  <div class="tabs"><button id="tabCommit" class="active">${m.commitTab}</button><button id="tabShelf">${m.shelfTab}</button></div>
  <div id="commitContent" class="commit-content">
  <div class="toolbar">
    <button class="tb-btn" id="btnRefresh" title="${m.refresh}">
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M13 8a5 5 0 1 1-1.4-3.5M13 2.5v2.8h-2.8"/></svg>
    </button>
    <button class="tb-btn" id="btnNewCl" title="${m.newChangelist}">
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M8 3.5v9M3.5 8h9"/></svg>
    </button>
    <span class="tb-sep"></span>
    <button class="tb-btn" id="btnRollback" title="${m.rollbackChecked}">
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 4L2 7l3 3"/><path d="M2.5 7h7a3.5 3.5 0 1 1 0 7H7"/></svg>
    </button>
    <button class="tb-btn" id="btnShelve" title="${m.shelveChecked}">
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="3" width="11" height="3" rx="1"/><path d="M3.5 6v6.5a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V6"/><path d="M6.5 9.5h3"/></svg>
    </button>
    <button class="tb-btn" id="btnDiff" title="${m.showDiff}">
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M2.5 5.5h9M9 3l2.5 2.5L9 8M13.5 10.5h-9M7 8l-2.5 2.5L7 13"/></svg>
    </button>
    <span class="tb-sep"></span>
    <button class="tb-btn" id="btnExpand" title="${m.expandAll}">
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"><rect x="2.5" y="2.5" width="11" height="11" rx="2"/><path d="M8 5.5v5M5.5 8h5"/></svg>
    </button>
    <button class="tb-btn" id="btnCollapse" title="${m.collapseAll}">
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"><rect x="2.5" y="2.5" width="11" height="11" rx="2"/><path d="M5.5 8h5"/></svg>
    </button>
    <span class="spacer"></span>
    <button class="tb-btn" id="btnOpts" title="${m.options}">
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"><circle cx="8" cy="8" r="2.2"/><path d="M8 2v1.6M8 12.4V14M2 8h1.6M12.4 8H14M3.8 3.8l1.1 1.1M11.1 11.1l1.1 1.1M12.2 3.8l-1.1 1.1M4.9 11.1l-1.1 1.1"/></svg>
    </button>
  </div>
  <button class="preview-toggle" id="btnPreview">${m.previewDiff}</button>
  <div id="tree"></div>
  <div class="commit-area">
    <div class="amend-bar">
      <label class="amend-lbl"><input type="checkbox" class="cb" id="amendCb"> ${m.amend}</label>
      <button class="link-btn" id="amendTargetBtn" disabled>${m.lastCommit} ▾</button>
      <span class="spacer"></span>
      <span id="selBadge"></span>
      <button class="tb-btn ai-btn" id="aiBtn" title="${m.aiGenerateTitle}">
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"><path d="M8 1.5l1.3 3.7L13 6.5l-3.7 1.3L8 11.5 6.7 7.8 3 6.5l3.7-1.3L8 1.5z"/><path d="M12.5 10.5l.6 1.6 1.6.6-1.6.6-.6 1.6-.6-1.6-1.6-.6 1.6-.6.6-1.6z"/></svg>
      </button>
      <button class="tb-btn" id="historyBtn" title="${m.historyTitle}">
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"><circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.2l2.2 1.3"/></svg>
      </button>
    </div>
    <textarea id="msg" placeholder="${m.msgPlaceholder}"></textarea>
    <div class="btn-row">
      <button class="btn-primary" id="commitBtn">${m.commit}</button>
      <button class="btn-sec" id="commitPushBtn">${m.commitAndPush}</button>
    </div>
  </div>
  </div>
  <div id="shelfContent"></div>
</div>
<div id="popover"></div>
<script nonce="${nonce}">(${COMMIT_CLIENT_JS})();</script>
</body>
</html>`;
  }
}

function groupByRepo(ctx, files) {
  const map = new Map();
  for (const f of files) {
    const repo = ctx.repos.find((r) => r.root === f.repoRoot);
    if (!repo) continue;
    if (!map.has(repo)) map.set(repo, []);
    map.get(repo).push(f.relPath);
  }
  return map;
}

module.exports = {
  CommitPanelProvider,
  buildCommitModel,
  compactDirectoryChains,
  COMMIT_CLIENT_JS,
  sanitizeFileName,
};
