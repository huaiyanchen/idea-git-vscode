'use strict';

const path = require('path');
const vscode = require('vscode');
const { getMessages, getLocale } = require('../i18n');
const { getNonce, shortSha, formatDate } = require('../util');
const { tabKey, smartDate, aggregateRefs, buildDirectoryTree, computeGraph } = require('./logModel');
const LANE_COLORS = ['#4ea1ff','#62c554','#c678dd','#e5c07b','#e06c75','#56b6c2','#d19a66','#98c379'];
// The CSS column defaults and the persisted panel widths must agree, so both
// read the same constants.
const DEFAULT_LEFT_WIDTH = 210;
const DEFAULT_RIGHT_WIDTH = 320;
const COMPACT_RIGHT_WIDTH = 250;
// How many commits a single log page holds.
const LOG_PAGE_SIZE = 200;
// Clicking a commit row starts several git processes; coalesce the clicks.
const SELECT_DEBOUNCE_MS = 130;

/**
 * Key used to merge the authors of several repositories. Authors without an
 * e-mail address fall back to their name so that they do not overwrite each
 * other.
 */
function authorKey(author) {
  const email = String((author && author.email) || '').trim();
  if (email) return `email:${email.toLowerCase()}`;
  const name = String((author && author.name) || '').trim();
  return name ? `name:${name.toLowerCase()}` : '';
}

function buildGraphSvg(layout) {
  const height = 22, width = Math.max(16, layout.lanes * 12 + 8), cy = 11;
  const elements = [];
  for (const edge of layout.edges) {
    const x1 = edge.from * 12 + 7, x2 = edge.to * 12 + 7, color = LANE_COLORS[edge.color % 8];
    if (edge.long) {
      elements.push(`<text class="long-edge" x="${x2 - 3}" y="19" fill="${color}" font-size="12">↓</text>`);
      continue;
    }
    const y1 = edge.top ? 0 : cy, y2 = edge.bottom ? height : cy;
    if (y1 === y2) continue;
    const mid = (y1 + y2) / 2;
    elements.push(`<path d="M${x1} ${y1} C${x1} ${mid},${x2} ${mid},${x2} ${y2}" fill="none" stroke="${color}" stroke-width="1.5"/>`);
  }
  const cx = layout.lane * 12 + 7;
  elements.push(`<circle cx="${cx}" cy="${cy}" r="3.5" fill="${layout.isMerge ? 'var(--vscode-editor-background)' : LANE_COLORS[layout.lane % 8]}" stroke="${LANE_COLORS[layout.lane % 8]}" stroke-width="1.5"/>`);
  return `<svg class="gsvg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${elements.join('')}</svg>`;
}

const LOG_CLIENT_JS = String.raw`
(function initLogPanel(rootDoc, api) {
  const doc = rootDoc || document;
  const vscode = api || (typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : { postMessage() {} });
  if (typeof window !== 'undefined') window.__ideaGitApi = vscode;
  const state = {
    i18n: {}, commits: [], branchGroups: [], repoRoots: [],
    filter: { text: '', regex: false, matchCase: false, noMerges: false, branch: '__ALL__', author: '', since: '', until: '', paths: '' },
    selectedShas: [], activeSha: '', showLongEdges: false, loading: false, hasMore: true,
    selectTimer: null, pathTimer: null, searchTimer: null,
  };
  const t = (k, f) => (state.i18n && state.i18n[k]) || f || k;

  const listEl = doc.getElementById('commitList');
  const branchTreeEl = doc.getElementById('branchTree');
  const filesEl = doc.getElementById('cfiles');
  const detailsEl = doc.getElementById('cdetails');
  const popoverEl = doc.getElementById('logPopover');
  const renderedIds = new Set();

  function closePop() { if (popoverEl) { popoverEl.style.display = 'none'; popoverEl.innerHTML = ''; } }

  function openPop(items, x, y, anchorRect = null, options = {}) {
    if (!popoverEl) return;
    popoverEl.innerHTML = '';
    // Clicks inside the popup (the search field in particular) must not close
    // it: the document level handler closes the popup on every other click.
    popoverEl.onclick = (e) => { e.stopPropagation(); };
    const showSearch = options.forceSearch || options.input || items.length > 8;
    if (showSearch) {
      const search = doc.createElement('input');
      search.placeholder = options.placeholder || t('logSearchPlaceholder', 'Text or hash…');
      if (options.input) {
        search.value = options.value || '';
        search.oninput = () => { if (options.onInput) options.onInput(search.value); };
      } else {
        search.oninput = () => {
          const q = search.value.toLowerCase();
          for (const el of popoverEl.querySelectorAll('.pop-item')) el.style.display = el.textContent.toLowerCase().includes(q) ? 'block' : 'none';
        };
      }
      popoverEl.appendChild(search);
    }
    for (const it of items) {
      const el = doc.createElement('div');
      el.className = it.sep ? 'pop-sep' : 'pop-item';
      el.textContent = it.label || '';
      if (!it.sep) el.onclick = (e) => { e.stopPropagation(); closePop(); if (it.onClick) it.onClick(); };
      popoverEl.appendChild(el);
    }
    popoverEl.style.display = 'block';
    popoverEl.style.left = '0';
    popoverEl.style.top = '0';
    popoverEl.style.maxHeight = '';
    let r = popoverEl.getBoundingClientRect();
    if (r.height > window.innerHeight - 8) {
      popoverEl.style.maxHeight = Math.max(40, window.innerHeight - 8) + 'px';
      r = popoverEl.getBoundingClientRect();
    }
    const anchor = anchorRect || { left: x, right: x, top: y, bottom: y };
    popoverEl.style.left = Math.max(4, Math.min(anchor.left, window.innerWidth - r.width - 4)) + 'px';
    const belowY = anchor.bottom + 4;
    const aboveY = anchor.top - r.height - 4;
    const fitsBelow = belowY + r.height <= window.innerHeight - 4;
    const popoverY = fitsBelow ? belowY : Math.max(4, aboveY);
    popoverEl.style.top = Math.max(4, Math.min(popoverY, window.innerHeight - r.height - 4)) + 'px';
  }

  function emitFilter() { vscode.postMessage({ type: 'filter', filter: state.filter }); updateFilterPills(); }

  function updateFilterPills() {
    const all = t('logAll', 'All');
    const branch = state.filter.branch === '__ALL__' ? all : state.filter.branch.split('::').pop();
    doc.getElementById('pillBranch').textContent = t('logBranchPrefix', 'Branch: ') + branch;
    doc.getElementById('clearBranch').style.display = state.filter.branch === '__ALL__' ? 'none' : 'inline';
    doc.getElementById('pillUser').textContent = t('logUserPrefix', 'User: ') + (state.filter.author || all);
    doc.getElementById('pillDate').textContent = t('logDatePrefix', 'Date: ') + (state.filter.since || state.filter.until ? (state.filter.since || '…') + '~' + (state.filter.until || '…') : all);
    doc.getElementById('pillPath').textContent = t('logPathPrefix', 'Paths: ') + (state.filter.paths || all);
    for (const [id, key] of [['togRegex', 'regex'], ['togCase', 'matchCase'], ['togNoMerge', 'noMerges']]) {
      doc.getElementById(id).classList.toggle('on', !!state.filter[key]);
    }
  }

  function renderBranches() {
    if (!branchTreeEl) return;
    branchTreeEl.innerHTML = '';
    const q = doc.getElementById('branchSearch').value.toLowerCase();
    const serverScope = state.branchGroups.find((g) => g.kind === 'scope');
    const scope = [{ name: t('logAllBranches', 'All Branches'), filterVal: '__ALL__', kind: 'scope' }].concat(
      (serverScope ? serverScope.items : []).map((b) => ({
        name: b.name,
        filterVal: b.filterVal,
        kind: 'head',
        repoRoot: b.repoRoot,
        repoName: b.repoName,
        repoColor: b.repoColor,
        isCurrent: b.isCurrent,
        ahead: b.ahead,
        behind: b.behind,
        gone: b.gone,
      }))
    );
    const groups = [{ title: t('logScope', 'Scope'), kind: 'scope', items: scope }].concat(state.branchGroups.filter(g => g.kind !== 'scope'));
    for (const group of groups) {
      const items = group.items.filter(b => !q || b.name.toLowerCase().includes(q) || (b.repoName || '').toLowerCase().includes(q));
      if (!items.length) continue;
      const h = doc.createElement('div');
      h.className = 'bsec';
      h.textContent = group.title + (group.kind === 'scope' ? '' : ' (' + items.length + ')');
      branchTreeEl.appendChild(h);
      for (const b of items) {
        const row = doc.createElement('div');
        row.className = 'brow' + (state.filter.branch === b.filterVal ? ' active' : '');
        row.innerHTML = '<span class="rootdot"></span><span class="bname"></span><span class="bsub"></span><span class="repo"></span>';
        const rootDot = row.querySelector('.rootdot');
        if (b.repoColor) { rootDot.style.background = b.repoColor; rootDot.title = b.repoRoot || ''; } else rootDot.remove();
        row.querySelector('.bname').textContent = (b.favorite ? '★ ' : '') + (b.isCurrent ? '● ' : '') + b.name;
        const badges = [];
        if (b.behind > 0) badges.push('↓' + b.behind);
        if (b.ahead > 0) badges.push('↑' + b.ahead);
        if (b.gone) badges.push('gone');
        row.querySelector('.bsub').textContent = badges.join(' ');
        row.querySelector('.repo').textContent = b.repoName ? '(' + b.repoName + ')' : '';
        row.onclick = () => { state.filter.branch = b.filterVal; emitFilter(); renderBranches(); };
        row.oncontextmenu = (e) => { e.preventDefault(); if (b.repoRoot) showBranchMenu(b, e.clientX, e.clientY); };
        branchTreeEl.appendChild(row);
      }
    }
  }

  function showBranchMenu(b, x, y) {
    const act = (command) => vscode.postMessage({ type: 'branchAction', command, branch: b, repoRoot: b.repoRoot });
    openPop([
      { label: t('ctxCheckout', 'Checkout'), onClick: () => act('ideaGit.branchCheckout') },
      { label: t('ctxCheckoutRebase', 'Checkout and Rebase'), onClick: () => act('ideaGit.branchCheckoutAndRebase') },
      { label: t('ctxNewBranchFromBr', 'New Branch from ') + b.name, onClick: () => act('ideaGit.branchCreate') },
      { label: t('ctxMergeCurrent', 'Merge into Current'), onClick: () => act('ideaGit.branchMerge') },
      { label: t('ctxRebaseOnto', 'Rebase onto ') + b.name, onClick: () => act('ideaGit.branchRebase') },
      { label: t('ctxUpdateFF', 'Update'), onClick: () => act('ideaGit.branchUpdate') },
      { label: t('ctxCompareCurrent', 'Compare with Current'), onClick: () => act('ideaGit.branchCompare') },
      { label: t('ctxDiffWT', 'Diff Working Tree'), onClick: () => act('ideaGit.branchDiffWorkingTree') },
      { label: t('ctxToggleFav', 'Toggle Favorite'), onClick: () => act('ideaGit.branchToggleFavorite') },
      { label: t('ctxRename', 'Rename'), onClick: () => act('ideaGit.branchRename') },
      { label: t('ctxDelete', 'Delete'), onClick: () => act('ideaGit.branchDelete') },
      { label: t('ctxCopyBranchName', 'Copy Branch Name'), onClick: () => act('ideaGit.branchCopyName') },
    ], x, y, null, { placeholder: t('logBranchFilterPlaceholder', 'Filter branches…') });
  }

  function selectCommit(c, e) {
    const id = c.repoRoot + '::' + c.sha;
    if (e && (e.ctrlKey || e.metaKey)) {
      state.selectedShas = state.selectedShas.includes(id) ? state.selectedShas.filter(x => x !== id) : [...state.selectedShas, id];
    } else if (e && e.shiftKey && state.activeSha) {
      const first = state.commits.findIndex(x => x.repoRoot + '::' + x.sha === state.activeSha);
      const last = state.commits.findIndex(x => x.repoRoot + '::' + x.sha === id);
      if (first >= 0 && last >= 0) state.selectedShas = state.commits.slice(Math.min(first, last), Math.max(first, last) + 1).map(x => x.repoRoot + '::' + x.sha);
    } else {
      state.selectedShas = [id];
    }
    state.activeSha = id;
    paintSelection();
    scheduleSelect(c);
  }

  // Selecting a commit starts several git processes (the file list, the commit
  // body, the branches that contain the commit, ...). Rapid clicks are
  // coalesced so that only the last selection is resolved.
  function scheduleSelect(c) {
    const payload = {
      type: 'selectCommit', sha: c.sha, repoRoot: c.repoRoot,
      shas: state.selectedShas.slice(), commit: c,
    };
    if (state.selectTimer) clearTimeout(state.selectTimer);
    state.selectTimer = setTimeout(() => {
      state.selectTimer = null;
      vscode.postMessage(payload);
    }, ${SELECT_DEBOUNCE_MS});
  }

  function paintSelection() {
    for (const row of listEl.querySelectorAll('.crow')) row.classList.toggle('sel', state.selectedShas.includes(row.dataset.id));
    doc.getElementById('selStatus').textContent = state.selectedShas.length > 1
      ? t('logSelectedCommits', '{n} commits selected').replace('{n}', String(state.selectedShas.length))
      : '';
  }

  function renderCommits(append) {
    if (!listEl) return;
    if (!append) {
      listEl.innerHTML = '';
      renderedIds.clear();
    }
    if (!state.commits.length) {
      if (!append) listEl.innerHTML = '<div class="empty">' + t('logNoCommits', 'No matching commits') + '</div>';
      return;
    }
    for (const c of state.commits) {
      const id = c.repoRoot + '::' + c.sha;
      if (renderedIds.has(id)) continue;
      renderedIds.add(id);
      const row = doc.createElement('div');
      row.className = 'crow' + (c.isMerge ? ' merge' : '') + (state.selectedShas.includes(id) ? ' sel' : '');
      row.dataset.id = id;
      row.innerHTML = '<span class="rootstripe"></span><span class="gcol">' + (c.svg || '') + '</span><span class="csubj"></span><span class="crefs"></span><span class="cauth"></span><span class="cdate"></span>';
      const stripe = row.querySelector('.rootstripe');
      if (c.repoColor) { stripe.style.background = c.repoColor; stripe.title = c.repoRoot || ''; } else stripe.remove();
      row.querySelector('.csubj').textContent = c.subject;
      row.querySelector('.cauth').textContent = c.authorName + (c.differentCommitter ? '*' : '');
      row.querySelector('.cdate').textContent = c.smartDate;
      const refs = row.querySelector('.crefs');
      for (const r of (c.refs || [])) {
        const el = doc.createElement('span');
        el.className = 'ref ref-' + r.type;
        el.textContent = r.label;
        refs.appendChild(el);
      }
      if (state.repoRoots.length > 1) {
        const el = doc.createElement('span');
        el.className = 'repo';
        el.textContent = '(' + c.repoName + ')';
        refs.appendChild(el);
      }
      row.onclick = (e) => selectCommit(c, e);
      row.oncontextmenu = (e) => {
        e.preventDefault();
        const id = c.repoRoot + '::' + c.sha;
        if (!state.selectedShas.includes(id)) selectCommit(c, null);
        showCommitMenu(c, e.clientX, e.clientY);
      };
      listEl.appendChild(row);
    }
  }

  function commitAction(command, c) {
    vscode.postMessage({
      type: 'commitAction', command, sha: c.sha, repoRoot: c.repoRoot,
      shas: state.selectedShas.map(id => id.split('::').pop()),
      commit: c,
    });
  }

  function showCommitMenu(c, x, y) {
    const items = [
      { label: t('ctxCopySha', 'Copy Revision Number'), onClick: () => commitAction('ideaGit.commitCopySha', c) },
      { label: t('ctxCopyChangedPaths', 'Copy Changed Relative Paths'), onClick: () => vscode.postMessage({ type: 'copyPaths', shas: state.selectedShas }) },
      { sep: true },
      { label: t('ctxCherryPick', 'Cherry-Pick'), onClick: () => commitAction('ideaGit.commitCherryPick', c) },
      { label: t('ctxCherryPickNoCommit', 'Cherry-Pick (No Commit)'), onClick: () => commitAction('ideaGit.commitCherryPickNoCommit', c) },
      { label: t('ctxRevert', 'Revert Commit'), onClick: () => commitAction('ideaGit.commitRevert', c) },
    ];
    if (c.isHead) {
      items.push({ label: t('ctxUndoCommit', 'Undo Commit'), onClick: () => commitAction('ideaGit.commitUndo', c) });
    }
    items.push(
      { label: t('ctxReword', 'Edit Commit Message'), onClick: () => commitAction('ideaGit.commitReword', c) },
      { label: t('ctxDropCommit', 'Drop Commit'), onClick: () => commitAction('ideaGit.commitDrop', c) },
      { label: t('ctxSquash', 'Squash Selected Commits'), onClick: () => commitAction('ideaGit.commitSquash', c) },
      { label: t('ctxInteractiveRebase', 'Interactively Rebase from Here'), onClick: () => commitAction('ideaGit.rebaseInteractive', c) },
      { label: t('ctxPushUpTo', 'Push All up to Here'), onClick: () => commitAction('ideaGit.commitPushUpTo', c) },
      { sep: true },
      { label: t('ctxCompareVersions', 'Compare Versions'), onClick: () => commitAction('ideaGit.compareVersions', c) },
      { label: t('ctxNewBranchFrom', 'New Branch from Commit'), onClick: () => commitAction('ideaGit.commitCreateBranch', c) },
      { label: t('ctxNewTagAt', 'New Tag at Commit'), onClick: () => commitAction('ideaGit.commitCreateTag', c) },
      { label: t('ctxResetSoft', 'Reset Soft'), onClick: () => commitAction('ideaGit.commitResetSoft', c) },
      { label: t('ctxResetMixed', 'Reset Mixed'), onClick: () => commitAction('ideaGit.commitResetMixed', c) },
      { label: t('ctxResetKeep', 'Reset Keep'), onClick: () => commitAction('ideaGit.commitResetKeep', c) },
      { label: t('ctxResetHard', 'Reset Hard'), onClick: () => commitAction('ideaGit.commitResetHard', c) },
    );
    openPop(items, x, y);
  }

  function fileAction(type, f) { vscode.postMessage({ type, sha: f.sha, repoRoot: f.repoRoot, file: f }); }

  function renderFileNode(node, container, depth) {
    for (const dir of node.children) {
      const title = doc.createElement('div');
      title.className = 'fdir';
      title.style.paddingLeft = (depth * 12 + 8) + 'px';
      title.textContent = '▾ ' + dir.label;
      container.appendChild(title);
      renderFileNode(dir, container, depth + 1);
    }
    for (const f of node.files) {
      const row = doc.createElement('div');
      row.className = 'frow';
      row.style.paddingLeft = (depth * 12 + 8) + 'px';
      row.innerHTML = '<span class="fst">' + f.status + '</span><span class="fpath"></span>';
      row.querySelector('.fpath').textContent = f.path.split('/').pop();
      row.title = f.path;
      row.onclick = () => fileAction('diffCommitFile', f);
      row.oncontextmenu = (e) => {
        e.preventDefault();
        openPop([
          { label: t('ctxShowDiff', 'Show Diff'), onClick: () => fileAction('diffCommitFile', f) },
          { label: t('ctxRevertSelectedChanges', 'Revert Selected Changes'), onClick: () => fileAction('revertSelectedChanges', f) },
          { label: t('ctxCherryPickFile', 'Cherry-Pick Selected Changes'), onClick: () => fileAction('cherryPickFile', f) },
          { label: t('ctxGetFromRev', 'Get from Revision'), onClick: () => fileAction('getFileFromRev', f) },
          { label: t('ctxFileHistory', 'Show File History'), onClick: () => fileAction('fileHistory', f) },
        ], e.clientX, e.clientY);
      };
      container.appendChild(row);
    }
  }

  function renderDetails(detail) {
    filesEl.innerHTML = '';
    detailsEl.innerHTML = '';
    if (!detail) { filesEl.innerHTML = '<div class="empty">' + t('logSelectCommit', 'Select commit to view changes') + '</div>'; return; }
    renderFileNode(detail.fileTree, filesEl, 0);
    const branches = detail.branches || [];
    const branchSummary = branches.length
      ? t('logInBranches', 'In {n} branches: ').replace('{n}', String(branches.length)) + branches.slice(0, 4).join(', ') + (branches.length > 4 ? ' …' : '')
      : '';
    const dualTime = detail.authorDateStr !== detail.commitDateStr
      ? t('logAuthoredOn', 'Authored on ') + detail.authorDateStr + ' · ' + t('logCommittedOn', 'Committed on ') + detail.commitDateStr
      : t('logCommittedOn', 'Committed on ') + detail.commitDateStr;
    const committerNote = detail.differentCommitter ? ' (' + t('logCommitter', 'committer') + ': ' + detail.committerName + ')' : '';
    detailsEl.innerHTML = '<div class="d-msg"></div><div class="d-meta"></div><div class="d-time"></div><div class="d-branches"></div>';
    detailsEl.querySelector('.d-msg').textContent = detail.body || detail.subject || '';
    detailsEl.querySelector('.d-meta').textContent = detail.short + ' · ' + detail.authorName + committerNote;
    detailsEl.querySelector('.d-time').textContent = dualTime;
    detailsEl.querySelector('.d-branches').textContent = branchSummary;
  }

  const bind = (id, fn) => { const el = doc.getElementById(id); if (el) el.onclick = fn; };

  bind('pillBranch', (e) => {
    e.stopPropagation();
    const items = [{ label: t('logAll', 'All'), onClick: () => { state.filter.branch = '__ALL__'; emitFilter(); renderBranches(); } }];
    for (const g of state.branchGroups.filter(x => x.kind !== 'scope')) {
      for (const b of g.items) {
        items.push({ label: gTitle(b) + ' ' + b.name + ' (' + b.repoName + ')', onClick: () => { state.filter.branch = b.filterVal; emitFilter(); renderBranches(); } });
      }
    }
    openPop(items, e.clientX, e.clientY, e.currentTarget.getBoundingClientRect(), { placeholder: t('logBranchFilterPlaceholder', 'Filter branches…') });
  });
  function gTitle(b) { return b.kind === 'tag' ? 'Tag' : b.kind === 'remote' ? 'Remote' : 'Branch'; }
  bind('clearBranch', (e) => { e.stopPropagation(); state.filter.branch = '__ALL__'; emitFilter(); renderBranches(); });
  for (const [id, key] of [['togRegex', 'regex'], ['togCase', 'matchCase'], ['togNoMerge', 'noMerges']]) {
    bind(id, () => { state.filter[key] = !state.filter[key]; emitFilter(); });
  }
  bind('copyFiles', () => {
    const shas = state.selectedShas.length ? state.selectedShas : (state.activeSha ? [state.activeSha] : []);
    if (shas.length) vscode.postMessage({ type: 'copyPaths', shas });
  });
  bind('pillUser', () => vscode.postMessage({ type: 'requestAuthors' }));
  bind('pillPath', (e) => {
    e.stopPropagation();
    openPop([], e.clientX, e.clientY, e.currentTarget.getBoundingClientRect(), {
      input: true,
      placeholder: t('logPathSearchPlaceholder', 'Filter paths…'),
      value: state.filter.paths,
      onInput: (value) => {
        clearTimeout(state.pathTimer);
        state.pathTimer = setTimeout(() => { state.filter.paths = value.trim(); emitFilter(); }, 300);
      },
    });
  });
  bind('pillDate', (e) => {
    e.stopPropagation();
    const today = new Date().toISOString().slice(0, 10);
    const ago = (days) => new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
    openPop([
      { label: t('logDateToday', 'Today'), onClick: () => { state.filter.since = today; state.filter.until = today; emitFilter(); } },
      { label: t('logDate7d', 'Last 7 Days'), onClick: () => { state.filter.since = ago(7); state.filter.until = ''; emitFilter(); } },
      { label: t('logDate30d', 'Last 30 Days'), onClick: () => { state.filter.since = ago(30); state.filter.until = ''; emitFilter(); } },
      { label: t('logDate1y', 'Last 1 Year'), onClick: () => { state.filter.since = ago(365); state.filter.until = ''; emitFilter(); } },
      { label: t('logDateClear', 'Clear Date'), onClick: () => { state.filter.since = ''; state.filter.until = ''; emitFilter(); } },
    ], e.clientX, e.clientY, e.currentTarget.getBoundingClientRect(), { placeholder: t('logDateSearchPlaceholder', 'Filter dates…'), forceSearch: true });
  });
  bind('btnClear', () => {
    state.filter = { text: '', regex: false, matchCase: false, noMerges: false, branch: '__ALL__', author: '', since: '', until: '', paths: '' };
    doc.getElementById('searchInput').value = '';
    emitFilter(); renderBranches();
  });
  bind('btnEye', (e) => {
    e.stopPropagation();
    openPop([
      { label: (state.showLongEdges ? '✓ ' : '') + t('logShowLongEdges', 'Show Long Edges'), onClick: () => { state.showLongEdges = !state.showLongEdges; doc.body.classList.toggle('hide-long', !state.showLongEdges); } },
    ], e.clientX, e.clientY, e.currentTarget.getBoundingClientRect());
  });

  doc.getElementById('searchInput').oninput = (e) => { state.filter.text = e.target.value; clearTimeout(state.searchTimer); state.searchTimer = setTimeout(emitFilter, 250); };
  doc.getElementById('branchSearch').oninput = renderBranches;

  listEl.onscroll = () => {
    closePop();
    if (state.hasMore && !state.loading && listEl.scrollTop + listEl.clientHeight >= listEl.scrollHeight - 20) {
      state.loading = true;
      vscode.postMessage({ type: 'loadMore' });
    }
  };
  listEl.tabIndex = 0;
  listEl.onkeydown = (e) => {
    let index = state.commits.findIndex(c => c.repoRoot + '::' + c.sha === state.activeSha);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      index = Math.max(0, Math.min(state.commits.length - 1, index + (e.key === 'ArrowDown' ? 1 : -1)));
      if (state.commits[index]) selectCommit(state.commits[index], e);
    } else if (e.key === 'Enter') {
      const file = (state.activeDetails && state.activeDetails.files && state.activeDetails.files[0]) || null;
      if (file) fileAction('diffCommitFile', file);
    }
  };
  doc.addEventListener('click', closePop);

  function onHostMessage(msg) {
    if (!msg) return;
    if (msg.type === 'data') {
      state.i18n = msg.i18n || state.i18n;
      state.commits = msg.append ? state.commits.concat(msg.commits || []) : (msg.commits || []);
      state.branchGroups = msg.branchGroups || [];
      state.repoRoots = msg.repoRoots || [];
      state.filter = { ...state.filter, ...(msg.filter || {}) };
      state.hasMore = msg.hasMore !== false;
      state.loading = false;
      updateFilterPills(); renderBranches(); renderCommits(!!msg.append);
    } else if (msg.type === 'details') {
      state.activeDetails = msg.detail || null;
      renderDetails(msg.detail);
    } else if (msg.type === 'authors') {
      openPop([
        { label: t('logAllAuthors', 'All Authors'), onClick: () => { state.filter.author = ''; emitFilter(); } },
        ...(msg.authors || []).map(a => ({ label: a.name + ' (' + a.count + ')', onClick: () => { state.filter.author = a.name; emitFilter(); } })),
      ], 0, 0, doc.getElementById('pillUser').getBoundingClientRect(), { placeholder: t('logAuthorSearchPlaceholder', 'Filter authors…'), forceSearch: true });
    } else if (msg.type === 'setPath') {
      state.filter.paths = msg.paths; emitFilter();
    }
  }

  if (typeof window !== 'undefined') window.addEventListener('message', (e) => onHostMessage(e.data));
  renderDetails(null);
  return { state, onHostMessage, renderCommits, renderBranches, selectCommit, openPop, showCommitMenu, showBranchMenu };
})`;

function renderLogHtml(nonce, compact = false, widths = null) {
  const m=getMessages();
  return `<!DOCTYPE html><html lang="${getLocale()==='zh'?'zh-CN':'en'}"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'"><style>
  *{box-sizing:border-box}html,body{margin:0;height:100%;font:12px var(--vscode-font-family);color:var(--vscode-foreground);background:var(--vscode-editor-background);overflow:hidden}.root{height:100%;display:flex;flex-direction:column}.bar{display:flex;gap:5px;align-items:center;padding:5px 8px;border-bottom:1px solid var(--vscode-panel-border);flex-wrap:nowrap;overflow-x:auto;overflow-y:hidden}input{background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border);outline:none}#searchInput{flex:1 1 140px;min-width:60px;max-width:420px}.pill,.tog{background:transparent;border:0;color:var(--vscode-descriptionForeground);cursor:pointer;padding:3px 5px;flex-shrink:0}.pill:hover{background:var(--vscode-toolbar-hoverBackground)}.tog.on{color:var(--vscode-focusBorder)}.spacer{flex:1;min-width:0}#btnEye,#btnClear,#selStatus{flex-shrink:0}.main{display:grid;grid-template-columns:minmax(0,min(var(--left-width,${DEFAULT_LEFT_WIDTH}px),32%)) 5px minmax(0,1fr) 5px minmax(0,min(var(--right-width,${DEFAULT_RIGHT_WIDTH}px),42%));flex:1;min-height:0;overflow-x:auto}.b-pane,.r-pane{display:flex;flex-direction:column;min-width:0;overflow:hidden}.c-pane{overflow:auto}.b-pane{border-right:1px solid var(--vscode-panel-border)}.r-pane{border-left:1px solid var(--vscode-panel-border)}#branchSearch{margin:6px;padding:4px}#branchTree,#cfiles{overflow:auto;flex:1}.bsec{padding:7px 8px 3px;color:var(--vscode-descriptionForeground);font-size:10px;text-transform:uppercase}.brow{display:flex;padding:4px 10px;cursor:pointer;gap:5px}.rootdot{width:8px;height:8px;border-radius:50%;flex:none;align-self:center}.rootstripe{width:3px;height:13px;border-radius:2px;flex:none}.brow:hover,.brow.active{background:var(--vscode-list-activeSelectionBackground)}.bname{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.repo{color:var(--vscode-descriptionForeground);font-size:10px}.crow{height:23px;display:flex;align-items:center;gap:6px;padding:0 8px;white-space:nowrap;cursor:pointer}.crow:hover,.crow.sel{background:var(--vscode-list-activeSelectionBackground)}.crow.merge{color:var(--vscode-descriptionForeground)}.csubj{flex:1;min-width:120px;overflow:hidden;text-overflow:ellipsis}.crefs{display:flex;gap:3px}.ref{font-size:10px;padding:0 4px;border-radius:3px}.ref-head,.ref-local{color:#62c554;background:#62c55422}.ref-remote{color:#c678dd;background:#c678dd22}.ref-tag{color:#e5c07b;border:1px dashed #e5c07b}.cauth{width:140px;overflow:hidden;text-overflow:ellipsis;color:var(--vscode-descriptionForeground)}.cdate{width:132px;text-align:right;color:var(--vscode-descriptionForeground);font-variant-numeric:tabular-nums}.r-hdr{padding:7px 9px;border-bottom:1px solid var(--vscode-panel-border);font-weight:600;display:flex;align-items:center;gap:8px}.fdir{padding:4px;color:var(--vscode-descriptionForeground)}.frow{display:flex;gap:6px;padding:4px 8px;cursor:pointer}.frow:hover{background:var(--vscode-list-hoverBackground)}.fst{color:#6897bb;font-weight:bold}#cdetails{border-top:1px solid var(--vscode-panel-border);padding:8px;max-height:40%;overflow:auto}.d-msg{white-space:pre-wrap}.d-meta{color:var(--vscode-descriptionForeground);margin-top:6px}.empty{padding:22px;text-align:center;color:var(--vscode-descriptionForeground)}#logPopover{display:none;position:fixed;z-index:99;min-width:220px;max-width:430px;max-height:360px;overflow:auto;background:var(--vscode-menu-background);color:var(--vscode-menu-foreground);border:1px solid var(--vscode-menu-border);box-shadow:0 5px 18px #0006;padding:4px}.pop-item{padding:6px 9px;cursor:pointer;white-space:nowrap}.pop-item:hover{background:var(--vscode-menu-selectionBackground)}.pop-sep{border-top:1px solid var(--vscode-panel-border);margin:4px}.splitter{cursor:col-resize;background:var(--vscode-panel-border)}.hide-long .long-edge{display:none}${compact?'.b-pane,.splitter{display:none}.main{grid-template-columns:minmax(0,1fr) minmax(0,min(var(--right-width,${COMPACT_RIGHT_WIDTH}px),42%))}.cauth{display:none}':''}
  </style></head><body><div class="root"><div class="bar"><input id="searchInput" placeholder="${m.logSearchPlaceholder}"><button class="tog" id="togRegex" title="${m.logRegex}">.*</button><button class="tog" id="togCase" title="${m.logCase}">Cc</button><button class="tog" id="togNoMerge" title="${m.logNoMerges}">⤵</button><button class="pill" id="pillBranch" title="${m.logBranchPrefix}">${m.logBranchPrefix}${m.logAll}</button><button class="pill" id="clearBranch" title="${m.logClearFilters}">×</button><button class="pill" id="pillUser">${m.logUserPrefix}${m.logAll}</button><button class="pill" id="pillDate">${m.logDatePrefix}${m.logAll}</button><button class="pill" id="pillPath">${m.logPathPrefix}${m.logAll}</button><span class="spacer"></span><span id="selStatus"></span><button class="pill" id="btnEye" title="${m.logViewOptions}">◉</button><button class="pill" id="btnClear" title="${m.logClearFilters}">✕</button></div><div class="main"><div class="b-pane"><input id="branchSearch" placeholder="${m.logBranchSearchPlaceholder}"><div id="branchTree"></div></div><div class="splitter" data-side="left"></div><div class="c-pane" id="commitList"></div><div class="splitter" data-side="right"></div><div class="r-pane"><div class="r-hdr"><span>${m.logChangedFiles}</span><span class="spacer"></span><button class="pill" id="copyFiles" title="${m.logCopyPaths}">⧉ ${m.logCopyPaths}</button></div><div id="cfiles"></div><div id="cdetails"></div></div></div></div><div id="logPopover"></div><script nonce="${nonce}">(${LOG_CLIENT_JS})();</script><script nonce="${nonce}">
  (()=>{const api=window.__ideaGitApi;const saved=${JSON.stringify(widths || getPanelWidths())};for(const [k,v] of Object.entries(saved))document.documentElement.style.setProperty('--'+k+'-width',v+'px');let side='',sideStart=0,sideWidth=0;document.querySelectorAll('.splitter').forEach(el=>el.onmousedown=e=>{side=el.dataset.side;sideStart=e.clientX;sideWidth=parseInt(getComputedStyle(document.documentElement).getPropertyValue('--'+side+'-width'))||240;e.preventDefault()});document.onmousemove=e=>{if(!side)return;const delta=(e.clientX-sideStart)*(side==='right'?-1:1);document.documentElement.style.setProperty('--'+side+'-width',Math.max(140,Math.min(600,sideWidth+delta))+'px')};document.onmouseup=()=>{if(!side)return;const width=parseInt(getComputedStyle(document.documentElement).getPropertyValue('--'+side+'-width'));if(api&&api.postMessage)api.postMessage({type:'persistWidths',side,width});side=''}})();
  </script></body>
</html>`;
}

function getPanelWidths(){try{const raw=(typeof process!=='undefined'&&process.env&&process.env.IDEA_GIT_PANEL_WIDTHS)||'{}';const parsed=JSON.parse(raw);return {left:parsed.left||DEFAULT_LEFT_WIDTH,right:parsed.right||DEFAULT_RIGHT_WIDTH}}catch{return {left:DEFAULT_LEFT_WIDTH,right:DEFAULT_RIGHT_WIDTH}}}

class LogSession {
  constructor(ctx, webview, repos, filter, compact = false, onDispose = null) {
    this.ctx = ctx;
    this.webview = webview;
    this.repos = repos;
    this.filter = { text: '', regex: false, matchCase: false, noMerges: false, branch: '__ALL__', author: '', since: '', until: '', paths: '', ...filter };
    this.compact = compact;
    this.disposed = false;
    this.req = 0;
    this.pushSeq = 0;
    this.count = LOG_PAGE_SIZE;
    this.previousCount = 0;
    // Incremental paging state: the commits that were already delivered, the
    // per repository offsets and the commits that were fetched but not shown
    // yet.
    this.loggedCommits = [];
    this.loggedKeys = new Set();
    this.repoOffsets = new Map();
    this.repoBuffers = new Map();
    this.onDispose = onDispose;
  }

  repoFor(root) {
    if (root) {
      const hit = this.repos.find(r => r.root === root);
      if (hit) return hit;
    }
    return this.repos[0] || null;
  }

  scopedRepos() {
    const branch = this.filter.branch || '__ALL__';
    if (branch.includes('::')) {
      const root = branch.split('::')[0];
      const repo = this.repos.find(r => r.root === root);
      if (repo) return [repo];
    }
    return this.repos;
  }

  async push(append = false) {
    if (this.disposed) return;
    const seq = ++this.pushSeq;
    if (!append) {
      this.count = LOG_PAGE_SIZE;
      this.loggedCommits = [];
      this.loggedKeys = new Set();
      this.repoOffsets = new Map();
      this.repoBuffers = new Map();
      this.previousCount = 0;
    }
    const filter = { ...this.filter, graph: false };
    if (filter.branch && filter.branch.includes('::')) {
      const [root, ...rest] = filter.branch.split('::');
      filter.branch = rest.join('::');
    }
    const repos = this.scopedRepos();
    // Only the next page is fetched: the already loaded commits are kept.
    const lists = await Promise.all(repos.map(async (repo) => {
      const repoFilter = {
        ...filter,
        maxCount: LOG_PAGE_SIZE + 1,
        skip: this.repoOffsets.get(repo.root) || 0,
      };
      const raw = await repo.getLog(repoFilter);
      const buffer = this.repoBuffers.get(repo.root) || [];
      const seen = new Set();
      const pending = [];
      for (const c of buffer.concat(raw || [])) {
        const key = `${repo.root}::${c.sha}`;
        if (this.loggedKeys.has(key) || seen.has(key)) continue;
        seen.add(key);
        pending.push({
          ...c,
          repoRoot: repo.root,
          repoName: repo.displayName || repo.name,
          repoColor: repo.rootColor,
          isHead: repo.state && repo.state.headOid ? repo.state.headOid === c.sha : false,
        });
      }
      return { repo, pending };
    }));
    if (this.disposed || seq !== this.pushSeq) return;
    const merged = lists.flatMap((x) => x.pending).sort((a, b) => new Date(b.commitDate) - new Date(a.commitDate));
    const page = merged.slice(0, LOG_PAGE_SIZE);
    const pageKeys = new Set(page.map((c) => `${c.repoRoot}::${c.sha}`));
    for (const { repo, pending } of lists) {
      // The commits that did not fit on this page stay buffered for the next
      // one, the offset only counts the commits that were really delivered.
      this.repoBuffers.set(repo.root, pending.filter((c) => !pageKeys.has(`${c.repoRoot}::${c.sha}`)));
      const delivered = page.filter((c) => c.repoRoot === repo.root).length;
      this.repoOffsets.set(repo.root, (this.repoOffsets.get(repo.root) || 0) + delivered);
    }
    const hasMore = lists.reduce((sum, x) => sum + (this.repoBuffers.get(x.repo.root) || []).length, 0) > 0;
    this.hasMoreBuffer = hasMore;
    const allCommits = this.loggedCommits.concat(page);
    const layouts = computeGraph(allCommits);
    const offset = this.loggedCommits.length;
    page.forEach((c, i) => {
      c.short = shortSha(c.sha);
      c.smartDate = smartDate(c.commitDate);
      c.authorDateStr = formatDate(c.authorDate);
      c.commitDateStr = formatDate(c.commitDate);
      c.svg = buildGraphSvg(layouts[offset + i]);
    });
    this.loggedCommits = allCommits;
    for (const c of page) this.loggedKeys.add(`${c.repoRoot}::${c.sha}`);
    const commits = page;
    this.previousCount = allCommits.length;
    const branchGroups = aggregateRefs(this.repos, (root, name) => this.ctx.isFavoriteBranch(root, name));
    this.webview.postMessage({
      type: 'data', append, compact: this.compact, hasMore,
      i18n: getMessages(), commits, branchGroups,
      repoRoots: this.repos.map(r => r.root), filter: this.filter,
    });
  }

  async handle(msg) {
    if (!msg || this.disposed) return;
    if (msg.type === 'filter') {
      this.filter = { ...this.filter, ...msg.filter };
      this.count = LOG_PAGE_SIZE;
      this.previousCount = 0;
      await this.push();
      return;
    }
    if (msg.type === 'loadMore') {
      if (this.hasMoreBuffer) {
        // Only the next page is fetched, the commits that are already shown
        // stay in place.
        await this.push(true);
      }
      return;
    }
    if (msg.type === 'persistWidths') {
      const widths = this.ctx._loadState?.('ideaGit.logPanelWidths', {}) || {};
      widths[msg.side] = msg.width;
      this.ctx._saveState?.('ideaGit.logPanelWidths', widths);
      return;
    }
    if (msg.type === 'requestAuthors') {
      const map = new Map();
      for (const r of this.repos) {
        let authors = [];
        try {
          authors = typeof r.getAuthors === 'function' ? (await r.getAuthors()) || [] : [];
        } catch {
          authors = [];
        }
        for (const a of authors) {
          const key = authorKey(a);
          if (!key) continue;
          const count = Number(a.count) || 0;
          const prev = map.get(key);
          if (prev) {
            prev.count += count;
            if (!prev.email && a.email) prev.email = a.email;
          } else {
            map.set(key, { name: a.name || key, email: a.email || '', count });
          }
        }
      }
      const authors = [...map.values()].sort((a, b) => b.count - a.count || String(a.name).localeCompare(String(b.name)));
      this.webview.postMessage({ type: 'authors', authors });
      return;
    }
    if (msg.type === 'promptPath') {
      const p = await vscode.window.showInputBox({
        prompt: getMessages().logPathSearchPlaceholder,
        value: this.filter.paths,
      });
      if (p !== undefined) this.webview.postMessage({ type: 'setPath', paths: p.trim() });
      return;
    }

    const repo = this.repoFor(msg.repoRoot);
    if (!repo) return;
    if (msg.type === 'selectCommit') {
      const req = ++this.req;
      const ids = msg.shas?.length ? msg.shas : [`${repo.root}::${msg.sha}`];
      const selected = ids.map(id => {
        const [root, sha] = id.split('::');
        return { repo: this.repoFor(root), sha };
      }).filter(x => x.repo && x.sha);
      const files = [];
      for (const item of selected) {
        for (const f of await item.repo.getCommitFiles(item.sha)) files.push({ ...f, repoRoot: item.repo.root, sha: item.sha });
      }
      // The client already knows the commit it selected, so the extra
      // `git log --grep <sha>` lookup is only used as a fallback.
      const known = msg.commit && msg.commit.sha === msg.sha ? msg.commit : null;
      const [body, branches, raw] = await Promise.all([
        repo.getCommitBody(msg.sha),
        repo.getBranchesContaining(msg.sha),
        known ? Promise.resolve([]) : repo.getLog({ text: msg.sha, maxCount: 1, graph: false }),
      ]);
      if (this.disposed || this.req !== req) return;
      const c = known || raw[0] || {};
      this.webview.postMessage({
        type: 'details',
        detail: {
          sha: msg.sha, short: shortSha(msg.sha), subject: c.subject || '', body,
          authorName: c.authorName || '', committerName: c.committerName || '',
          authorDateStr: formatDate(c.authorDate), commitDateStr: formatDate(c.commitDate),
          differentCommitter: Boolean(c.differentCommitter),
          branches, files, fileTree: buildDirectoryTree(files),
        },
      });
      return;
    }
    if (msg.type === 'diffCommitFile') { await vscode.commands.executeCommand('ideaGit.diffCommitFile', { repo, sha: msg.sha, file: msg.file }); return; }
    if (msg.type === 'revertSelectedChanges') { await vscode.commands.executeCommand('ideaGit.revertSelectedChanges', { repo, sha: msg.sha, file: msg.file }); await this.push(); return; }
    if (msg.type === 'cherryPickFile') { await vscode.commands.executeCommand('ideaGit.commitCherryPickFiles', { repo, sha: msg.sha, paths: [msg.file.path] }); return; }
    if (msg.type === 'getFileFromRev') { await vscode.commands.executeCommand('ideaGit.branchGetFile', { repo, ref: msg.sha, relPath: msg.file.path }); return; }
    if (msg.type === 'fileHistory') { await vscode.commands.executeCommand('ideaGit.fileHistory', vscode.Uri.file(path.join(repo.root, msg.file.path))); return; }
    if (msg.type === 'copyPaths') {
      const paths = new Set();
      for (const id of msg.shas || []) {
        const [root, sha] = id.split('::');
        const target = this.repoFor(root);
        if (!target) continue;
        for (const f of await target.getCommitFiles(sha)) paths.add(f.path);
      }
      await vscode.env.clipboard.writeText([...paths].sort().join('\n'));
      return;
    }
    if (msg.type === 'commitAction' || msg.type === 'branchAction') {
      const target = msg.repoRoot ? this.repoFor(msg.repoRoot) : repo;
      await vscode.commands.executeCommand(msg.command, {
        repo: target,
        sha: msg.sha,
        shas: (msg.shas || []).map(id => id.split('::').pop()),
        commit: msg.commit,
        branch: msg.branch,
      });
      await this.push();
    }
  }
}

class LogPanelManager {
  constructor(ctx) { this.ctx = ctx; this.tabs = new Map(); }

  async openTab(repo, initialBranch = '__ALL__', initialFilter = {}) {
    if (!repo) return;
    const key = tabKey(repo, initialBranch, initialFilter);
    const existing = this.tabs.get(key);
    if (existing) { existing.panel.reveal(); return existing; }
    const panel = vscode.window.createWebviewPanel('ideaGit.logTab', `Git Log — ${repo.displayName || repo.name}${initialFilter.paths ? ` (${initialFilter.paths})` : ''}`, vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true });
    panel.webview.html = renderLogHtml(getNonce(), false, this.ctx._loadState('ideaGit.logPanelWidths', {}));
    const session = new LogSession(this.ctx, panel.webview, [repo], { branch: initialBranch, ...initialFilter });
    const entry = { panel, session, repo };
    this.tabs.set(key, entry);
    const onRepoChange = (ev) => { if (!session.disposed && ev.headChanged) session.push(); };
    repo.on('change', onRepoChange);
    panel.onDidDispose(() => {
      session.disposed = true;
      repo.off('change', onRepoChange);
      this.tabs.delete(key);
    });
    panel.webview.onDidReceiveMessage((msg) => {
      Promise.resolve(session.handle(msg)).catch((err) => {
        vscode.window.showErrorMessage(`IDEA Git: ${err?.message || err}`);
      });
    });
    await session.push();
    return entry;
  }

  dispose() { for (const e of this.tabs.values()) e.panel.dispose(); this.tabs.clear(); }
}
module.exports={LogPanelManager,LogSession,buildGraphSvg,renderLogHtml,LOG_CLIENT_JS,getPanelWidths,authorKey,LOG_PAGE_SIZE,DEFAULT_LEFT_WIDTH,DEFAULT_RIGHT_WIDTH,COMPACT_RIGHT_WIDTH};
