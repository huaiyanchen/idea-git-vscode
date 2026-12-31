'use strict';

const vscode = require('vscode');
const actions = require('../git/actions');
const { escapeHtml, getNonce, shortSha, formatDate } = require('../util');
const { getLocale, getMessages, t } = require('../i18n');

/**
 * Collect the outgoing commits of every repository.
 *
 * A single repository that cannot be inspected (a fresh clone without an
 * upstream, a repository without commits, a broken remote) must not stop the
 * whole dialog: the failure is reported for that repository only.
 */
async function collectPushPayloads(repos) {
  const results = await Promise.all(
    repos.map(async (repo) => {
      const state = repo.state || {};
      const base = {
        root: repo.root,
        name: repo.displayName || repo.name,
        branch: state.branch,
        upstream: state.upstream || (state.branch ? `origin/${state.branch}` : ''),
        hasUpstream: Boolean(state.upstream),
        error: '',
        commits: [],
      };
      try {
        const outgoing = await repo.getOutgoingCommits(base.branch, state.upstream || undefined);
        base.commits = (outgoing || []).map((c) => ({
          sha: c.sha,
          short: shortSha(c.sha),
          subject: c.subject,
          author: c.authorName,
          date: formatDate(c.authorDate),
        }));
      } catch (err) {
        base.error = (err && err.message) ? err.message : String(err);
      }
      return base;
    })
  );
  return {
    payloads: results,
    failures: results.filter((r) => r.error).map((r) => ({ root: r.root, name: r.name, error: r.error })),
  };
}

async function openPushDialog(ctx, targetRepo = null, targetSha = '') {
  const repos = targetRepo ? [targetRepo] : ctx.repos;
  if (!repos.length) {
    vscode.window.showInformationMessage(getMessages().noRepoInWorkspace);
    return;
  }

  const { payloads: repoPayloads, failures } = await collectPushPayloads(repos);
  if (failures.length) {
    const summary = failures.map((f) => `${f.name}: ${f.error}`).join('; ');
    vscode.window.showWarningMessage(t('pushLoadFailed', { n: failures.length, summary }));
  }

  const panel = vscode.window.createWebviewPanel(
    'ideaGit.pushDialog',
    'Push Commits (IDEA)',
    vscode.ViewColumn.Active,
    { enableScripts: true }
  );

  const nonce = getNonce();
  panel.webview.html = renderPushHtml(nonce, repoPayloads, targetSha);

  panel.webview.onDidReceiveMessage(async (msg) => {
    if (msg.type === 'cancel') {
      panel.dispose();
      return;
    }
    if (msg.type === 'push') {
      const selectedRoots = new Set(msg.repos || []);
      const forceWithLease = Boolean(msg.forceWithLease);
      const pushTags = msg.pushTags || false;

      if (forceWithLease) {
        const ok = await vscode.window.showWarningMessage(
          t('forcePushGenericConfirm'),
          { modal: true },
          'Force Push'
        );
        if (ok !== 'Force Push') return;
      }

      const targets = repos.filter((r) => selectedRoots.has(r.root));
      let pushed = 0;
      for (const r of targets) {
        try {
          await actions.pushRepo(r, {
            forceWithLease,
            pushTags,
            targetSha: msg.targetSha || '',
            setUpstreamFlag: !r.state.upstream,
          });
          pushed++;
        } catch (err) {
          vscode.window.showErrorMessage(t('pushRepoFailed', { repo: r.displayName || r.name, error: err.message }));
        }
      }
      if (pushed > 0) {
        vscode.window.showInformationMessage(t('pushedRepos', { n: pushed, force: forceWithLease ? t('pushForceSuffix') : '' }));
      }
      panel.dispose();
    }
  });
}

function renderPushHtml(nonce, repoPayloads, targetSha, messages = getMessages()) {
  const i18n = {
    errorPrefix: messages.pushErrorPrefix,
    upToDate: messages.pushUpToDate,
    newBranch: messages.pushNewBranch,
  };
  const dataJson = JSON.stringify({ repos: repoPayloads, targetSha, i18n }).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="${getLocale() === 'zh' ? 'zh-CN' : 'en'}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 16px; margin: 0; font-size: 13px; }
  h2 { margin: 0 0 12px; font-size: 15px; font-weight: 600; }
  .repo { border: 1px solid var(--vscode-panel-border); border-radius: 4px; margin-bottom: 12px; overflow: hidden; }
  .repo-hdr { display: flex; align-items: center; gap: 8px; padding: 8px 10px; background: var(--vscode-sideBarSectionHeader-background); font-weight: 600; }
  .branch-map { color: var(--vscode-textLink-foreground); font-weight: 500; }
  .commit { display: flex; gap: 10px; padding: 5px 12px; border-top: 1px solid var(--vscode-panel-border); font-size: 12px; }
  .sha { font-family: var(--vscode-editor-font-family); color: var(--vscode-descriptionForeground); }
  .subj { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .meta { color: var(--vscode-descriptionForeground); white-space: nowrap; }
  .empty { padding: 10px 12px; color: var(--vscode-descriptionForeground); font-style: italic; }
  .error { padding: 10px 12px; color: var(--vscode-errorForeground, #f14c4c); font-style: italic; }
  .opts { display: flex; flex-wrap: wrap; gap: 16px; align-items: center; margin: 14px 0; padding: 10px; background: var(--vscode-editorWidget-background); border-radius: 4px; }
  select { background: var(--vscode-dropdown-background); color: var(--vscode-dropdown-foreground); border: 1px solid var(--vscode-dropdown-border); padding: 3px 6px; }
  .footer { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
  button { padding: 6px 14px; border: none; border-radius: 3px; cursor: pointer; font-size: 13px; }
  .btn-primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  .btn-danger { background: var(--vscode-inputValidation-errorBackground, #8b2020); color: #fff; }
  .btn-sec { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
</style>
</head>
<body>
  <h2>Push Commits${targetSha ? ` (up to ${escapeHtml(shortSha(targetSha))})` : ''}</h2>
  <div id="list"></div>
  <div class="opts">
    <label><input type="checkbox" id="force"> Force Push (--force-with-lease)</label>
    <label>Push tags:
      <select id="tags">
        <option value="">${escapeHtml(messages.pushTagsNoneOption)}</option>
        <option value="current">Current Branch (--follow-tags)</option>
        <option value="all">All (--tags)</option>
      </select>
    </label>
  </div>
  <div class="footer">
    <button class="btn-sec" id="cancel">Cancel</button>
    <button class="btn-primary" id="push">Push</button>
  </div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const DATA = ${dataJson};
  const list = document.getElementById('list');

  for (const r of DATA.repos) {
    const box = document.createElement('div');
    box.className = 'repo';
    const hdr = document.createElement('div');
    hdr.className = 'repo-hdr';

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'repo-cb';
    cb.dataset.root = r.root;
    cb.checked = !r.error && (r.commits.length > 0 || !r.hasUpstream);

    const nameEl = document.createElement('span');
    nameEl.textContent = r.name;
    nameEl.title = r.root;

    const mapEl = document.createElement('span');
    mapEl.className = 'branch-map';
    mapEl.textContent = r.branch + ' → ' + r.upstream;

    const metaEl = document.createElement('span');
    metaEl.className = 'meta';
    metaEl.textContent = '(' + r.commits.length + ' outgoing)';

    hdr.append(cb, nameEl, mapEl, metaEl);
    box.appendChild(hdr);
    if (r.error) {
      const em = document.createElement('div');
      em.className = 'error';
      em.textContent = DATA.i18n.errorPrefix + r.error;
      box.appendChild(em);
    } else if (!r.commits.length) {
      const em = document.createElement('div');
      em.className = 'empty';
      em.textContent = r.hasUpstream ? DATA.i18n.upToDate : DATA.i18n.newBranch;
      box.appendChild(em);
    } else {
      for (const c of r.commits) {
        const row = document.createElement('div');
        row.className = 'commit';
        row.innerHTML = '<span class="sha">' + c.short + '</span><span class="subj"></span><span class="meta"></span>';
        row.querySelector('.subj').textContent = c.subject;
        row.querySelector('.meta').textContent = c.author + ' · ' + c.date;
        box.appendChild(row);
      }
    }
    list.appendChild(box);
  }

  const forceEl = document.getElementById('force');
  const pushBtn = document.getElementById('push');
  forceEl.addEventListener('change', () => {
    pushBtn.textContent = forceEl.checked ? 'Force Push' : 'Push';
    pushBtn.className = forceEl.checked ? 'btn-danger' : 'btn-primary';
  });

  document.getElementById('cancel').addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
  pushBtn.addEventListener('click', () => {
    const repos = Array.from(document.querySelectorAll('.repo-cb:checked')).map(el => el.dataset.root);
    vscode.postMessage({
      type: 'push',
      repos,
      forceWithLease: forceEl.checked,
      pushTags: document.getElementById('tags').value || false,
      targetSha: DATA.targetSha || '',
    });
  });
</script>
</body>
</html>`;
}

module.exports = {
  openPushDialog,
  collectPushPayloads,
};
