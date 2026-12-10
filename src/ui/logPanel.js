'use strict';

const path = require('path');
const vscode = require('vscode');
const { getMessages, getLocale } = require('../i18n');
const { getNonce, shortSha, formatDate, relativeTime } = require('../util');

const LANE_COLORS = ['#4ea1ff', '#62c554', '#c678dd', '#e5c07b', '#e06c75', '#56b6c2', '#d19a66', '#98c379'];

function buildGraphSvg(graphPrefix, isMerge, rowHeight = 22) {
  const raw = String(graphPrefix || '');
  const lanes = Math.max(1, Math.ceil(raw.length / 2));
  const width = lanes * 12 + 6;
  const cy = Math.floor(rowHeight / 2);
  const elems = [];

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === ' ') continue;
    const lane = Math.floor(i / 2);
    const cx = lane * 12 + 8;
    const color = LANE_COLORS[lane % LANE_COLORS.length];

    if (ch === '*') {
      elems.push(`<line x1="${cx}" y1="0" x2="${cx}" y2="${rowHeight}" stroke="${color}" stroke-width="1.5" opacity="0.45"/>`);
      if (isMerge) {
        elems.push(`<circle cx="${cx}" cy="${cy}" r="3.5" fill="var(--vscode-editor-background)" stroke="${color}" stroke-width="2"/>`);
      } else {
        elems.push(`<circle cx="${cx}" cy="${cy}" r="3.5" fill="${color}"/>`);
      }
    } else if (ch === '|') {
      elems.push(`<line x1="${cx}" y1="0" x2="${cx}" y2="${rowHeight}" stroke="${color}" stroke-width="1.5"/>`);
    } else if (ch === '/') {
      const nextCx = (lane + 1) * 12 + 8;
      elems.push(`<line x1="${nextCx}" y1="0" x2="${cx}" y2="${rowHeight}" stroke="${color}" stroke-width="1.5"/>`);
    } else if (ch === '\\') {
      const nextCx = (lane + 1) * 12 + 8;
      elems.push(`<line x1="${cx}" y1="0" x2="${nextCx}" y2="${rowHeight}" stroke="${color}" stroke-width="1.5"/>`);
    } else if (ch === '_' || ch === '-') {
      elems.push(`<line x1="${cx - 6}" y1="${cy}" x2="${cx + 6}" y2="${cy}" stroke="${color}" stroke-width="1.5"/>`);
    }
  }
  return `<svg class="gsvg" width="${width}" height="${rowHeight}" viewBox="0 0 ${width} ${rowHeight}">${elems.join('')}</svg>`;
}

const LOG_CLIENT_JS = `
(function initLogPanel(rootDoc, api) {
  const doc = rootDoc || document;
  const vscode = api || (typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : { postMessage() {} });

  const state = {
    compact: false,
    i18n: {},
    commits: [],
    refs: { local: [], remote: [], tags: [] },
    favorites: [],
    repoRoot: '',
    currentBranch: '',
    headOid: '',
    filter: { text: '', regex: false, matchCase: false, noMerges: false, branch: '__ALL__', author: '', since: '', until: '', paths: '' },
    selectedShas: [],
    activeSha: '',
    activeDetails: null,
    branchSearch: '',
  };

  const t = (k, fallback) => (state.i18n && state.i18n[k]) || fallback || k;

  const listEl = doc.getElementById('commitList');
  const branchTreeEl = doc.getElementById('branchTree');
  const filesEl = doc.getElementById('cfiles');
  const detailsEl = doc.getElementById('cdetails');
  const searchEl = doc.getElementById('searchInput');
  const popoverEl = doc.getElementById('logPopover');
  const statusEl = doc.getElementById('selStatus');

  let searchTimer = null;

  function closePop() {
    if (popoverEl) { popoverEl.style.display = 'none'; popoverEl.innerHTML = ''; }
  }

  function openPop(items, x, y) {
    if (!popoverEl) return;
    popoverEl.innerHTML = '';
    for (const it of items) {
      if (it.sep) {
        const s = doc.createElement('div');
        s.className = 'pop-sep';
        if (it.label) s.textContent = it.label;
        popoverEl.appendChild(s);
        continue;
      }
      const d = doc.createElement('div');
      d.className = 'pop-item';
      d.textContent = it.label;
      d.addEventListener('click', (e) => {
        e.stopPropagation();
        closePop();
        if (it.onClick) it.onClick();
      });
      popoverEl.appendChild(d);
    }
    popoverEl.style.display = 'block';
    popoverEl.style.left = Math.max(6, Math.min(x, 680)) + 'px';
    popoverEl.style.top = Math.max(28, y) + 'px';
  }

  function emitFilter() {
    vscode.postMessage({ type: 'filter', filter: state.filter });
    updateFilterPills();
  }

  function updateFilterPills() {
    const setActive = (id, on) => {
      const el = doc.getElementById(id);
      if (el) el.classList.toggle('on', !!on);
    };
    setActive('togRegex', state.filter.regex);
    setActive('togCase', state.filter.matchCase);
    setActive('togNoMerge', state.filter.noMerges);

    const allLbl = t('logAll', 'All');
    const bPill = doc.getElementById('pillBranch');
    if (bPill) bPill.textContent = t('logBranchPrefix', 'Branch: ') + (state.filter.branch === '__ALL__' ? allLbl : state.filter.branch);
    const uPill = doc.getElementById('pillUser');
    if (uPill) uPill.textContent = t('logUserPrefix', 'User: ') + (state.filter.author || allLbl);
    const dPill = doc.getElementById('pillDate');
    if (dPill) dPill.textContent = t('logDatePrefix', 'Date: ') + (state.filter.since || state.filter.until ? (state.filter.since || '…') + '~' + (state.filter.until || '…') : allLbl);
    const pPill = doc.getElementById('pillPath');
    if (pPill) pPill.textContent = t('logPathPrefix', 'Paths: ') + (state.filter.paths || allLbl);
  }

  function renderBranches() {
    if (!branchTreeEl) return;
    branchTreeEl.innerHTML = '';
    const q = (state.branchSearch || '').toLowerCase();
    const favSet = new Set(state.favorites || []);

    const addSection = (title, items, kind) => {
      const filtered = items.filter(it => !q || it.name.toLowerCase().includes(q));
      if (!filtered.length && kind !== 'scope') return;
      const hdr = doc.createElement('div');
      hdr.className = 'bsec';
      hdr.textContent = title + (kind !== 'scope' ? ' (' + filtered.length + ')' : '');
      branchTreeEl.appendChild(hdr);
      for (const b of filtered) {
        const row = doc.createElement('div');
        row.className = 'brow' + (state.filter.branch === b.filterVal ? ' active' : '');
        row.dataset.name = b.name;
        const badges = [];
        if (b.behind > 0) badges.push('↓' + b.behind);
        if (b.ahead > 0) badges.push('↑' + b.ahead);
        row.innerHTML = '<span class="bname"></span><span class="bsub"></span>';
        row.querySelector('.bname').textContent = (favSet.has(b.name) ? '★ ' : '') + (b.isCurrent ? '● ' : '') + b.name;
        row.querySelector('.bsub').textContent = badges.join(' ');
        row.addEventListener('click', () => {
          state.filter.branch = b.filterVal;
          emitFilter();
          renderBranches();
        });
        if (kind === 'local' || kind === 'remote') {
          row.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            showBranchContextMenu(b, kind, e.clientX || 60, e.clientY || 80);
          });
        }
        branchTreeEl.appendChild(row);
      }
    };

    addSection(t('logScope', 'Scope'), [
      { name: t('logAllBranches', 'All Branches'), filterVal: '__ALL__' },
      { name: 'HEAD (' + (state.currentBranch || 'current') + ')', filterVal: '__CURRENT__' },
    ], 'scope');

    const allBranches = [...(state.refs.local || []), ...(state.refs.remote || [])];
    const favs = allBranches.filter(b => favSet.has(b.name)).map(b => ({ ...b, filterVal: b.name }));
    if (favs.length) addSection('Favorites ★', favs, 'local');

    addSection('Local', (state.refs.local || []).map(b => ({ ...b, filterVal: b.name })), 'local');
    addSection('Remote', (state.refs.remote || []).map(b => ({ ...b, filterVal: b.name })), 'remote');
    addSection('Tags', (state.refs.tags || []).map(tg => ({ ...tg, filterVal: tg.name })), 'tag');
  }

  function showBranchContextMenu(b, kind, x, y) {
    const act = (command) => vscode.postMessage({ type: 'branchAction', command, branch: b, kind });
    openPop([
      { label: t('ctxCheckout'), onClick: () => act('ideaGit.branchCheckout') },
      { label: t('ctxCheckoutRebase'), onClick: () => act('ideaGit.branchCheckoutAndRebase') },
      { label: t('ctxNewBranchFromBr') + b.name + '…', onClick: () => act('ideaGit.branchCreate') },
      { sep: true },
      { label: t('ctxMergeCurrent'), onClick: () => act('ideaGit.branchMerge') },
      { label: t('ctxRebaseOnto') + b.name, onClick: () => act('ideaGit.branchRebase') },
      { label: t('ctxUpdateFF'), onClick: () => act('ideaGit.branchUpdate') },
      { label: t('ctxCompareCurrent'), onClick: () => act('ideaGit.branchCompare') },
      { label: t('ctxDiffWT'), onClick: () => act('ideaGit.branchDiffWorkingTree') },
      { sep: true },
      { label: t('ctxToggleFav'), onClick: () => act('ideaGit.branchToggleFavorite') },
      { label: t('ctxRename'), onClick: () => act('ideaGit.branchRename') },
      { label: t('ctxDelete'), onClick: () => act('ideaGit.branchDelete') },
      { label: t('ctxCopyBranchName'), onClick: () => act('ideaGit.branchCopyName') },
    ], x, y);
  }

  function showCommitContextMenu(c, x, y) {
    const shas = state.selectedShas.includes(c.sha) ? state.selectedShas : [c.sha];
    const act = (command) => vscode.postMessage({ type: 'commitAction', command, sha: c.sha, shas, commit: c });
    const isHead = c.sha === state.headOid;
    openPop([
      { label: t('ctxCopySha') + ' (' + c.short + ')', onClick: () => act('ideaGit.commitCopySha') },
      { label: t('ctxCopyChangedPaths'), onClick: () => vscode.postMessage({ type: 'copyPaths', shas }) },
      { sep: true, label: t('secApplyHistory') },
      { label: t('ctxCherryPick') + (shas.length > 1 ? ' (' + shas.length + ')' : ''), onClick: () => act('ideaGit.commitCherryPick') },
      { label: t('ctxCherryPickNoCommit'), onClick: () => act('ideaGit.commitCherryPickNoCommit') },
      { label: t('ctxRevert'), onClick: () => act('ideaGit.commitRevert') },
      ...(isHead ? [{ label: t('ctxUndoCommit'), onClick: () => act('ideaGit.commitUndo') }] : []),
      { label: t('ctxReword'), onClick: () => act('ideaGit.commitReword') },
      { label: t('ctxDropCommit'), onClick: () => act('ideaGit.commitDrop') },
      ...(shas.length >= 2 ? [{ label: t('ctxSquash') + ' (' + shas.length + ')…', onClick: () => act('ideaGit.commitSquash') }] : []),
      { label: t('ctxInteractiveRebase'), onClick: () => act('ideaGit.rebaseInteractive') },
      { label: t('ctxPushUpTo'), onClick: () => act('ideaGit.commitPushUpTo') },
      { sep: true, label: t('secBranchTagReset') },
      { label: t('ctxNewBranchFrom'), onClick: () => act('ideaGit.commitCreateBranch') },
      { label: t('ctxNewTagAt'), onClick: () => act('ideaGit.commitCreateTag') },
      { label: t('ctxResetSoft'), onClick: () => act('ideaGit.commitResetSoft') },
      { label: t('ctxResetMixed'), onClick: () => act('ideaGit.commitResetMixed') },
      { label: t('ctxResetKeep'), onClick: () => act('ideaGit.commitResetKeep') },
      { label: t('ctxResetHard'), onClick: () => act('ideaGit.commitResetHard') },
    ], x, y);
  }

  function selectCommit(sha, ev) {
    if (ev && (ev.ctrlKey || ev.metaKey)) {
      if (state.selectedShas.includes(sha)) state.selectedShas = state.selectedShas.filter(s => s !== sha);
      else state.selectedShas = [...state.selectedShas, sha];
    } else if (ev && ev.shiftKey && state.activeSha) {
      const i1 = state.commits.findIndex(c => c.sha === state.activeSha);
      const i2 = state.commits.findIndex(c => c.sha === sha);
      if (i1 >= 0 && i2 >= 0) {
        const [lo, hi] = i1 < i2 ? [i1, i2] : [i2, i1];
        state.selectedShas = state.commits.slice(lo, hi + 1).map(c => c.sha);
      }
    } else {
      state.selectedShas = [sha];
    }
    state.activeSha = sha;
    paintSelection();
    vscode.postMessage({ type: 'selectCommit', sha, shas: state.selectedShas });
  }

  function paintSelection() {
    if (!listEl) return;
    const set = new Set(state.selectedShas);
    for (const row of listEl.querySelectorAll('.crow')) {
      row.classList.toggle('sel', set.has(row.dataset.sha));
    }
    if (statusEl) {
      statusEl.textContent = state.selectedShas.length > 1
        ? t('logSelectedCommits', '{n} selected').replace('{n}', String(state.selectedShas.length))
        : '';
    }
  }

  function renderCommits() {
    if (!listEl) return;
    listEl.innerHTML = '';
    if (!state.commits.length) {
      const em = doc.createElement('div');
      em.className = 'empty';
      em.textContent = t('logNoCommits', 'No matching commits');
      listEl.appendChild(em);
      return;
    }

    const selSet = new Set(state.selectedShas);
    for (const c of state.commits) {
      const row = doc.createElement('div');
      row.className = 'crow' + (selSet.has(c.sha) ? ' sel' : '');
      row.dataset.sha = c.sha;
      row.title = c.sha + ' · ' + c.authorName + ' · ' + c.authorDateStr;

      const refsHtml = (c.refs || []).map(r => '<span class="ref ref-' + r.type + '">' + r.label.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') + '</span>').join('');
      row.innerHTML =
        '<span class="gcol">' + (c.svg || '') + '</span>' +
        '<span class="csubj"></span>' +
        '<span class="crefs">' + refsHtml + '</span>' +
        '<span class="cdate"></span>' +
        '<span class="cauth"></span>';

      row.querySelector('.csubj').textContent = c.subject;
      row.querySelector('.cdate').textContent = c.relDate;
      row.querySelector('.cauth').textContent = c.authorName + (c.differentCommitter ? '*' : '');

      row.addEventListener('click', (e) => selectCommit(c.sha, e));
      row.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        if (!state.selectedShas.includes(c.sha)) selectCommit(c.sha, null);
        showCommitContextMenu(c, e.clientX || 120, e.clientY || 100);
      });
      listEl.appendChild(row);
    }
  }

  function renderDetails(detail) {
    state.activeDetails = detail;
    if (filesEl) {
      filesEl.innerHTML = '';
      for (const f of (detail.files || [])) {
        const row = doc.createElement('div');
        row.className = 'frow';
        row.innerHTML = '<span class="fst st-' + f.status + '">' + f.status + '</span><span class="fpath"></span>';
        row.querySelector('.fpath').textContent = f.path;
        row.addEventListener('click', () => {
          vscode.postMessage({ type: 'diffCommitFile', sha: detail.sha, file: f });
        });
        row.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          openPop([
            { label: t('ctxShowDiff'), onClick: () => vscode.postMessage({ type: 'diffCommitFile', sha: detail.sha, file: f }) },
            { label: t('ctxCherryPickFile'), onClick: () => vscode.postMessage({ type: 'cherryPickFile', sha: detail.sha, file: f }) },
            { label: t('ctxGetFromRev'), onClick: () => vscode.postMessage({ type: 'getFileFromRev', sha: detail.sha, file: f }) },
            { label: t('ctxFileHistory'), onClick: () => vscode.postMessage({ type: 'fileHistory', file: f }) },
          ], e.clientX || 320, e.clientY || 120);
        });
        filesEl.appendChild(row);
      }
    }
    if (detailsEl) {
      const branches = detail.branches || [];
      const branchSummary = branches.length
        ? t('logInBranches', 'In {n} branches: ').replace('{n}', String(branches.length)) + branches.slice(0, 4).join(', ') + (branches.length > 4 ? ' …' : '')
        : '';
      const dualTime = detail.authorDateStr !== detail.commitDateStr
        ? t('logAuthoredOn', 'Authored on ') + detail.authorDateStr + ' · ' + t('logCommittedOn', 'Committed on ') + detail.commitDateStr
        : t('logCommittedOn', 'Committed on ') + detail.commitDateStr;
      const committerNote = detail.differentCommitter ? ' (' + t('logCommitter', 'committer') + ': ' + detail.committerName + ')' : '';

      detailsEl.innerHTML =
        '<div class="d-msg"></div>' +
        '<div class="d-meta"></div>' +
        '<div class="d-time"></div>' +
        '<div class="d-branches"></div>';
      detailsEl.querySelector('.d-msg').textContent = detail.body || detail.subject || '';
      detailsEl.querySelector('.d-meta').textContent = detail.short + ' · ' + detail.authorName + committerNote;
      detailsEl.querySelector('.d-time').textContent = dualTime;
      detailsEl.querySelector('.d-branches').textContent = branchSummary;
    }
  }

  if (searchEl) {
    searchEl.addEventListener('input', () => {
      state.filter.text = searchEl.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(emitFilter, 250);
    });
  }
  const bSearchEl = doc.getElementById('branchSearch');
  if (bSearchEl) {
    bSearchEl.addEventListener('input', () => {
      state.branchSearch = bSearchEl.value;
      renderBranches();
    });
  }
  const bind = (id, fn) => { const el = doc.getElementById(id); if (el) el.addEventListener('click', fn); };
  bind('togRegex', () => { state.filter.regex = !state.filter.regex; emitFilter(); });
  bind('togCase', () => { state.filter.matchCase = !state.filter.matchCase; emitFilter(); });
  bind('togNoMerge', () => { state.filter.noMerges = !state.filter.noMerges; emitFilter(); });
  bind('btnClear', () => {
    state.filter = { text: '', regex: false, matchCase: false, noMerges: false, branch: '__ALL__', author: '', since: '', until: '', paths: '' };
    if (searchEl) searchEl.value = '';
    emitFilter();
    renderBranches();
  });
  bind('pillUser', (e) => { e.stopPropagation(); vscode.postMessage({ type: 'requestAuthors' }); });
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
    ], e.clientX || 260, 32);
  });
  bind('pillPath', () => vscode.postMessage({ type: 'promptPath' }));
  bind('copyFiles', () => {
    const shas = state.selectedShas.length ? state.selectedShas : (state.activeSha ? [state.activeSha] : []);
    if (shas.length) vscode.postMessage({ type: 'copyPaths', shas });
  });

  doc.addEventListener('click', closePop);
  if (listEl) listEl.addEventListener('scroll', closePop);

  function onHostMessage(msg) {
    if (!msg) return;
    if (msg.type === 'data') {
      state.compact = !!msg.compact;
      if (msg.i18n) state.i18n = msg.i18n;
      state.commits = msg.commits || [];
      state.refs = msg.refs || state.refs;
      state.favorites = msg.favorites || [];
      state.repoRoot = msg.repoRoot || '';
      state.currentBranch = msg.currentBranch || '';
      state.headOid = msg.headOid || '';
      if (msg.filter) state.filter = { ...state.filter, ...msg.filter };
      updateFilterPills();
      renderBranches();
      renderCommits();
    } else if (msg.type === 'details') {
      renderDetails(msg.detail);
    } else if (msg.type === 'authors') {
      const items = [
        { label: t('logAllAuthors', 'All Authors'), onClick: () => { state.filter.author = ''; emitFilter(); } },
        ...(msg.authors || []).slice(0, 40).map(a => ({
          label: a.name + (a.email ? ' <' + a.email + '>' : '') + ' · ' + a.count,
          onClick: () => { state.filter.author = a.name; emitFilter(); },
        })),
      ];
      openPop(items, 200, 32);
    } else if (msg.type === 'setPath') {
      state.filter.paths = msg.paths || '';
      emitFilter();
    }
  }

  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('message', (ev) => onHostMessage(ev.data));
  }

  return { state, onHostMessage, renderCommits, renderBranches, selectCommit };
})
`;

function renderLogHtml(nonce, compact = false) {
  const m = getMessages();
  const layoutCss = compact
    ? `.main { display: flex; flex-direction: column; flex: 1; overflow: hidden; }
       .b-pane { display: none; }
       .c-pane { flex: 1; overflow-y: auto; }
       .r-pane { height: 38%; border-top: 1px solid var(--vscode-panel-border); display: flex; flex-direction: column; overflow: hidden; }`
    : `.main { display: grid; grid-template-columns: 200px 1fr 310px; flex: 1; overflow: hidden; }
       .b-pane { border-right: 1px solid var(--vscode-panel-border); display: flex; flex-direction: column; overflow: hidden; }
       .c-pane { border-right: 1px solid var(--vscode-panel-border); overflow-y: auto; }
       .r-pane { display: flex; flex-direction: column; overflow: hidden; }`;

  return `<!DOCTYPE html>
<html lang="${getLocale() === 'zh' ? 'zh-CN' : 'en'}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; height: 100%; font-family: var(--vscode-font-family); font-size: 12px; color: var(--vscode-foreground); background: var(--vscode-editor-background); overflow: hidden; }
  .root { display: flex; flex-direction: column; height: 100%; }
  .bar { display: flex; align-items: center; gap: 6px; padding: 5px 8px; border-bottom: 1px solid var(--vscode-panel-border); flex-wrap: nowrap; overflow-x: auto; }
  .sbox { display: flex; align-items: center; border-bottom: 1px solid var(--vscode-input-border); padding-bottom: 1px; }
  #searchInput { background: transparent; border: none; color: var(--vscode-foreground); outline: none; width: ${compact ? '120px' : '185px'}; font-size: 12px; }
  .tog { background: transparent; border: none; color: var(--vscode-descriptionForeground); cursor: pointer; padding: 1px 4px; font-size: 11px; border-bottom: 2px solid transparent; }
  .tog.on { color: var(--vscode-foreground); border-bottom-color: var(--vscode-focusBorder); font-weight: 600; }
  .pill { background: transparent; border: none; color: var(--vscode-descriptionForeground); cursor: pointer; padding: 2px 6px; font-size: 11px; white-space: nowrap; border-radius: 4px; }
  .pill:hover { color: var(--vscode-foreground); background: var(--vscode-toolbar-hoverBackground); }
  .spacer { flex: 1; }
  ${layoutCss}
  #branchSearch { width: 100%; background: transparent; border: none; border-bottom: 1px solid var(--vscode-panel-border); color: var(--vscode-foreground); padding: 6px 8px; outline: none; font-size: 12px; }
  #branchTree { flex: 1; overflow-y: auto; padding: 4px 0; }
  .bsec { padding: 5px 8px 2px; font-size: 10px; text-transform: uppercase; color: var(--vscode-descriptionForeground); font-weight: 600; }
  .brow { display: flex; align-items: center; padding: 3px 10px; margin: 0 4px; border-radius: 4px; cursor: pointer; gap: 6px; }
  .brow:hover { background: var(--vscode-list-hoverBackground); }
  .brow.active { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
  .bname { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
  .bsub { font-size: 10px; color: var(--vscode-charts-blue, #4ea1ff); white-space: nowrap; }
  .crow { display: flex; align-items: center; height: 22px; padding: 0 8px; gap: 6px; cursor: pointer; white-space: nowrap; user-select: none; }
  .crow:hover { background: var(--vscode-list-hoverBackground); }
  .crow.sel { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
  .gcol { flex: 0 0 auto; display: flex; align-items: center; }
  .csubj { flex: 1; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
  .crefs { display: flex; gap: 4px; flex: 0 0 auto; }
  .ref { font-size: 10px; padding: 0 5px; border-radius: 3px; font-weight: 500; }
  .ref-head { background: rgba(229, 192, 123, 0.22); color: #e5c07b; border: 1px solid rgba(229,192,123,0.45); }
  .ref-local { background: rgba(98, 197, 84, 0.18); color: #62c554; border: 1px solid rgba(98,197,84,0.4); }
  .ref-remote { background: rgba(198, 120, 221, 0.18); color: #c678dd; border: 1px solid rgba(198,120,221,0.4); }
  .ref-tag { background: rgba(160, 160, 160, 0.15); color: var(--vscode-descriptionForeground); border: 1px dashed var(--vscode-descriptionForeground); }
  .cdate, .cauth { color: var(--vscode-descriptionForeground); font-size: 11px; flex: 0 0 auto; }
  .r-hdr { display: flex; align-items: center; padding: 5px 8px; font-size: 11px; font-weight: 600; border-bottom: 1px solid var(--vscode-panel-border); background: var(--vscode-sideBarSectionHeader-background); }
  #cfiles { flex: 1; overflow-y: auto; padding: 4px 0; }
  .frow { display: flex; align-items: center; gap: 6px; padding: 3px 8px; cursor: pointer; white-space: nowrap; }
  .frow:hover { background: var(--vscode-list-hoverBackground); }
  .fst { font-weight: 700; width: 14px; text-align: center; }
  .st-M { color: #6897bb; } .st-A, .st-R { color: #629755; } .st-D { color: #999; }
  .fpath { overflow: hidden; text-overflow: ellipsis; }
  #cdetails { border-top: 1px solid var(--vscode-panel-border); padding: 8px; font-size: 12px; max-height: 45%; overflow-y: auto; }
  .d-msg { white-space: pre-wrap; font-weight: 500; margin-bottom: 6px; }
  .d-meta, .d-time, .d-branches { color: var(--vscode-descriptionForeground); font-size: 11px; margin-top: 2px; }
  .empty { padding: 24px; text-align: center; color: var(--vscode-descriptionForeground); }
  #logPopover { display: none; position: fixed; z-index: 99; min-width: 215px; max-height: 320px; overflow-y: auto; background: var(--vscode-menu-background); color: var(--vscode-menu-foreground); border: 1px solid var(--vscode-menu-border); border-radius: 6px; box-shadow: 0 8px 24px rgba(0,0,0,0.4); padding: 4px; }
  .pop-item { padding: 5px 10px; border-radius: 4px; cursor: pointer; white-space: nowrap; }
  .pop-item:hover { background: var(--vscode-menu-selectionBackground); color: var(--vscode-menu-selectionForeground); }
  .pop-sep { border-top: 1px solid var(--vscode-menu-separatorBackground); margin: 4px 2px; padding: 4px 8px 1px; font-size: 10px; font-weight: 600; color: var(--vscode-descriptionForeground); text-transform: uppercase; }
</style>
</head>
<body>
<div class="root">
  <div class="bar">
    <div class="sbox">
      <input id="searchInput" type="text" placeholder="${m.logSearchPlaceholder}">
      <button class="tog" id="togRegex" title="${m.logRegex}">.*</button>
      <button class="tog" id="togCase" title="${m.logCase}">Cc</button>
      <button class="tog" id="togNoMerge" title="${m.logNoMerges}">⤵</button>
    </div>
    <button class="pill" id="pillBranch">${m.logBranchPrefix}${m.logAll}</button>
    <button class="pill" id="pillUser">${m.logUserPrefix}${m.logAll}</button>
    <button class="pill" id="pillDate">${m.logDatePrefix}${m.logAll}</button>
    <button class="pill" id="pillPath">${m.logPathPrefix}${m.logAll}</button>
    <span class="spacer"></span>
    <span id="selStatus" style="font-size:11px;color:var(--vscode-descriptionForeground)"></span>
    <button class="pill" id="btnClear" title="${m.logClearFilters}">✕</button>
  </div>
  <div class="main">
    <div class="b-pane">
      <input id="branchSearch" type="text" placeholder="${m.logBranchSearchPlaceholder}">
      <div id="branchTree"></div>
    </div>
    <div class="c-pane" id="commitList"></div>
    <div class="r-pane">
      <div class="r-hdr"><span>${m.logChangedFiles}</span><span class="spacer"></span><button class="pill" id="copyFiles" title="${m.logCopyPaths}">⧉ ${m.logCopyPaths}</button></div>
      <div id="cfiles"></div>
      <div id="cdetails"></div>
    </div>
  </div>
</div>
<div id="logPopover"></div>
<script nonce="${nonce}">(${LOG_CLIENT_JS})();</script>
</body>
</html>`;
}

class LogPanelManager {
  constructor(ctx) {
    this.ctx = ctx;
    this._tabs = new Map();
  }

  async openTab(repo, initialBranch = '__ALL__', initialFilter = {}) {
    if (!repo) return;
    const key = `${repo.root}::${initialBranch}`;
    const existing = this._tabs.get(key);
    if (existing) {
      existing.panel.reveal();
      return existing;
    }

    const title = `Git Log — ${repo.name}${initialBranch && initialBranch !== '__ALL__' ? ` (${initialBranch})` : ''}`;
    const panel = vscode.window.createWebviewPanel('ideaGit.logTab', title, vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
    });
    panel.webview.html = renderLogHtml(getNonce(), false);

    const filter = {
      text: '',
      regex: false,
      matchCase: false,
      noMerges: false,
      branch: initialBranch,
      author: '',
      since: '',
      until: '',
      paths: '',
      ...initialFilter,
    };

    const entry = { panel, repo, filter, disposed: false, _detailReqId: 0 };
    this._tabs.set(key, entry);

    const onRepoChange = (ev) => {
      if (!entry.disposed && ev.headChanged) this._pushData(entry);
    };
    repo.on('change', onRepoChange);

    panel.onDidDispose(() => {
      entry.disposed = true;
      repo.off('change', onRepoChange);
      this._tabs.delete(key);
    });

    panel.webview.onDidReceiveMessage((msg) => this._handleMessage(entry, msg));
    await this._pushData(entry);
    return entry;
  }

  async _pushData(entry) {
    if (entry.disposed) return;
    const commits = await entry.repo.getLog(entry.filter);
    if (entry.disposed) return;
    const payload = commits.map((c) => ({
      ...c,
      short: shortSha(c.sha),
      relDate: relativeTime(c.authorDate),
      authorDateStr: formatDate(c.authorDate),
      commitDateStr: formatDate(c.commitDate),
      svg: buildGraphSvg(c.graph, c.isMerge, 22),
    }));
    const favs = [...(entry.repo.state.refs.local || []), ...(entry.repo.state.refs.remote || [])]
      .filter((b) => this.ctx.isFavoriteBranch(entry.repo.root, b.name))
      .map((b) => b.name);

    entry.panel.webview.postMessage({
      type: 'data',
      compact: false,
      i18n: getMessages(),
      commits: payload,
      refs: entry.repo.state.refs,
      favorites: favs,
      repoRoot: entry.repo.root,
      currentBranch: entry.repo.state.branch,
      headOid: entry.repo.state.headOid,
      filter: entry.filter,
    });
  }

  async _handleMessage(entry, msg) {
    if (!msg || entry.disposed) return;
    const repo = entry.repo;

    if (msg.type === 'filter') {
      entry.filter = { ...entry.filter, ...(msg.filter || {}) };
      await this._pushData(entry);
      return;
    }
    if (msg.type === 'selectCommit' && msg.sha) {
      const reqId = ++entry._detailReqId;
      const [files, body, branches, rawCommits] = await Promise.all([
        repo.getCommitFiles(msg.sha),
        repo.getCommitBody(msg.sha),
        repo.getBranchesContaining(msg.sha),
        repo.getLog({ text: msg.sha, maxCount: 1, graph: false }),
      ]);
      if (entry.disposed || entry._detailReqId !== reqId) return;
      const c = rawCommits[0] || {};
      entry.panel.webview.postMessage({
        type: 'details',
        detail: {
          sha: msg.sha,
          short: shortSha(msg.sha),
          subject: c.subject || '',
          body,
          authorName: c.authorName || '',
          committerName: c.committerName || '',
          differentCommitter: Boolean(c.differentCommitter),
          authorDateStr: formatDate(c.authorDate),
          commitDateStr: formatDate(c.commitDate),
          branches,
          files,
        },
      });
      return;
    }
    if (msg.type === 'requestAuthors') {
      const authors = await repo.getAuthors();
      entry.panel.webview.postMessage({ type: 'authors', authors });
      return;
    }
    if (msg.type === 'promptPath') {
      const p = await vscode.window.showInputBox({
        prompt: getLocale() === 'zh' ? '输入路径过滤（多个路径用空格分隔，留空清除）' : 'Filter by path(s) (space-separated, empty to clear)',
        value: entry.filter.paths || '',
      });
      if (p !== undefined) entry.panel.webview.postMessage({ type: 'setPath', paths: p.trim() });
      return;
    }
    if (msg.type === 'copyPaths' && msg.shas?.length) {
      const all = new Set();
      for (const s of msg.shas) {
        const files = await repo.getCommitFiles(s);
        for (const f of files) all.add(f.path);
      }
      await vscode.env.clipboard.writeText(Array.from(all).sort().join('\n'));
      vscode.window.showInformationMessage(getLocale() === 'zh' ? `已复制 ${all.size} 个相对路径。` : `Copied ${all.size} relative path(s).`);
      return;
    }
    if (msg.type === 'diffCommitFile' && msg.sha && msg.file) {
      await vscode.commands.executeCommand('ideaGit.diffCommitFile', { repo, sha: msg.sha, file: msg.file });
      return;
    }
    if (msg.type === 'cherryPickFile' && msg.sha && msg.file) {
      await vscode.commands.executeCommand('ideaGit.commitCherryPickFiles', { repo, sha: msg.sha, paths: [msg.file.path] });
      return;
    }
    if (msg.type === 'getFileFromRev' && msg.sha && msg.file) {
      await vscode.commands.executeCommand('ideaGit.branchGetFile', { repo, ref: msg.sha, relPath: msg.file.path });
      return;
    }
    if (msg.type === 'fileHistory' && msg.file) {
      await vscode.commands.executeCommand('ideaGit.fileHistory', vscode.Uri.file(path.join(repo.root, msg.file.path)));
      return;
    }
    if (msg.type === 'commitAction' && msg.command) {
      await vscode.commands.executeCommand(msg.command, { repo, sha: msg.sha, shas: msg.shas, commit: msg.commit });
      await this._pushData(entry);
      return;
    }
    if (msg.type === 'branchAction' && msg.command) {
      await vscode.commands.executeCommand(msg.command, { repo, branch: msg.branch });
      await this._pushData(entry);
    }
  }

  dispose() {
    for (const e of this._tabs.values()) e.panel.dispose();
    this._tabs.clear();
  }
}

module.exports = {
  LogPanelManager,
  buildGraphSvg,
  renderLogHtml,
  LOG_CLIENT_JS,
};
