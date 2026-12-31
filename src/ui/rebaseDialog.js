'use strict';

const vscode = require('vscode');
const actions = require('../git/actions');
const { escapeHtml, getNonce, shortSha } = require('../util');
const { getLocale, getMessages, t } = require('../i18n');

async function openInteractiveRebaseDialog(repo, baseSha) {
  const commits = await repo.getLog({ branch: 'HEAD', maxCount: 60, graph: false });
  const idx = baseSha ? commits.findIndex((c) => c.sha === baseSha) : Math.min(commits.length - 1, 10);
  const slice = idx >= 0 ? commits.slice(0, idx + 1) : commits.slice(0, 10);
  if (!slice.length) {
    vscode.window.showInformationMessage(t('rebaseNoCommits'));
    return;
  }

  // Chronological order (oldest first, matching git rebase -i todo)
  const oldestFirst = slice.slice().reverse().map((c) => ({
    sha: c.sha,
    short: shortSha(c.sha),
    subject: c.subject,
    author: c.authorName,
    action: 'pick',
  }));

  const parentBase = slice[slice.length - 1].parents[0] || '--root';

  const panel = vscode.window.createWebviewPanel(
    'ideaGit.rebaseDialog',
    `Interactive Rebase — ${repo.displayName || repo.name}`,
    vscode.ViewColumn.Active,
    { enableScripts: true }
  );

  const nonce = getNonce();
  panel.webview.html = renderRebaseHtml(nonce, repo.displayName || repo.name, parentBase, oldestFirst, getMessages());

  panel.webview.onDidReceiveMessage(async (msg) => {
    if (msg.type === 'cancel') {
      panel.dispose();
      return;
    }
    if (msg.type === 'start') {
      try {
        await actions.runInteractiveRebasePlan(repo, parentBase, msg.entries || [], msg.message || undefined);
        vscode.window.showInformationMessage(t('rebaseDone'));
        panel.dispose();
      } catch (err) {
        vscode.window.showErrorMessage(t('rebaseFailed', { error: err.message }));
        await repo.refresh();
      }
    }
  });
}

function renderRebaseHtml(nonce, repoName, parentBase, entries, messages = getMessages()) {
  const dataJson = JSON.stringify(entries).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="${getLocale() === 'zh' ? 'zh-CN' : 'en'}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 16px; margin: 0; font-size: 13px; }
  h2 { margin: 0 0 6px; font-size: 15px; }
  .sub { color: var(--vscode-descriptionForeground); margin-bottom: 12px; font-size: 12px; }
  table { width: 100%; border-collapse: collapse; border: 1px solid var(--vscode-panel-border); }
  th, td { padding: 6px 8px; border-bottom: 1px solid var(--vscode-panel-border); text-align: left; }
  th { background: var(--vscode-sideBarSectionHeader-background); font-size: 12px; }
  tr.drop td { opacity: 0.45; text-decoration: line-through; }
  .sha { font-family: var(--vscode-editor-font-family); color: var(--vscode-descriptionForeground); }
  select { background: var(--vscode-dropdown-background); color: var(--vscode-dropdown-foreground); border: 1px solid var(--vscode-dropdown-border); padding: 2px 6px; }
  .mv { cursor: pointer; background: transparent; border: 1px solid var(--vscode-panel-border); color: var(--vscode-foreground); padding: 1px 6px; border-radius: 3px; }
  textarea { width: 100%; box-sizing: border-box; margin-top: 10px; min-height: 60px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border); padding: 6px; font-family: var(--vscode-editor-font-family); }
  .footer { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
  button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 6px 14px; border-radius: 3px; cursor: pointer; }
  button.sec { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: none; padding: 6px 14px; border-radius: 3px; cursor: pointer; }
</style>
</head>
<body>
  <h2>Interactively Rebase Commits — ${escapeHtml(repoName)}</h2>
  <div class="sub">Base: <code>${escapeHtml(parentBase === '--root' ? '--root' : shortSha(parentBase))}</code> · ${escapeHtml(messages.rebaseOrderHint)}</div>
  <table>
    <thead><tr><th style="width:95px">Action</th><th style="width:80px">SHA</th><th>Subject</th><th style="width:110px">Author</th><th style="width:70px">Order</th></tr></thead>
    <tbody id="rows"></tbody>
  </table>
  <textarea id="msg" placeholder="${escapeHtml(messages.rebaseMessagePlaceholder)}"></textarea>
  <div class="footer">
    <button class="sec" id="cancel">Cancel</button>
    <button class="primary" id="start">Start Rebasing</button>
  </div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  let items = ${dataJson};
  const tbody = document.getElementById('rows');

  function render() {
    tbody.innerHTML = '';
    items.forEach((it, idx) => {
      const tr = document.createElement('tr');
      if (it.action === 'drop') tr.className = 'drop';
      tr.innerHTML =
        '<td><select data-i="' + idx + '">' +
        ['pick', 'reword', 'squash', 'fixup', 'drop'].map(a => '<option value="' + a + '"' + (it.action === a ? ' selected' : '') + '>' + a + '</option>').join('') +
        '</select></td>' +
        '<td class="sha">' + it.short + '</td>' +
        '<td class="subj"></td>' +
        '<td class="auth"></td>' +
        '<td><button class="mv" data-up="' + idx + '">↑</button> <button class="mv" data-dn="' + idx + '">↓</button></td>';
      tr.querySelector('.subj').textContent = it.subject;
      tr.querySelector('.auth').textContent = it.author;
      tbody.appendChild(tr);
    });
  }

  tbody.addEventListener('change', (e) => {
    if (e.target.tagName === 'SELECT') {
      const i = Number(e.target.dataset.i);
      items[i].action = e.target.value;
      render();
    }
  });

  tbody.addEventListener('click', (e) => {
    if (e.target.dataset.up !== undefined) {
      const i = Number(e.target.dataset.up);
      if (i > 0) { [items[i - 1], items[i]] = [items[i], items[i - 1]]; render(); }
    } else if (e.target.dataset.dn !== undefined) {
      const i = Number(e.target.dataset.dn);
      if (i < items.length - 1) { [items[i], items[i + 1]] = [items[i + 1], items[i]]; render(); }
    }
  });

  document.getElementById('cancel').addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
  document.getElementById('start').addEventListener('click', () => {
    vscode.postMessage({ type: 'start', entries: items, message: document.getElementById('msg').value.trim() });
  });
  render();
</script>
</body>
</html>`;
}

module.exports = {
  openInteractiveRebaseDialog,
};
