'use strict';

const vscode = require('vscode');
const actions = require('../git/actions');
const { escapeHtml, getNonce } = require('../util');
const { getLocale, getMessages, t } = require('../i18n');

async function openPartialCommitDialog(repo, relPath) {
  const parsed = await repo.getFileHunks(relPath);
  if (!parsed.hunks.length) {
    vscode.window.showInformationMessage(t('hunkNoChanges', { file: relPath }));
    return;
  }

  const panel = vscode.window.createWebviewPanel(
    'ideaGit.hunkDialog',
    `Partial Commit — ${relPath}`,
    vscode.ViewColumn.Active,
    { enableScripts: true }
  );

  const nonce = getNonce();
  panel.webview.html = renderHunkHtml(nonce, relPath, parsed.hunks, getMessages());

  panel.webview.onDidReceiveMessage(async (msg) => {
    if (msg.type === 'cancel') {
      panel.dispose();
      return;
    }
    if (msg.type === 'commit') {
      const selected = msg.selected || [];
      const message = (msg.message || '').trim();
      if (!selected.length) {
        vscode.window.showWarningMessage(t('hunkNoneSelected'));
        return;
      }
      if (!message) {
        vscode.window.showWarningMessage(t('hunkMessageRequired'));
        return;
      }
      try {
        await actions.commitPartialHunks(repo, relPath, parsed, selected, message);
        vscode.window.showInformationMessage(t('hunkCommitDone', { committed: selected.length, total: parsed.hunks.length }));
        panel.dispose();
      } catch (err) {
        vscode.window.showErrorMessage(t('hunkCommitFailed', { error: err.message }));
      }
    }
  });
}

function renderHunkHtml(nonce, relPath, hunks, messages = getMessages()) {
  const hunksHtml = hunks
    .map((h) => {
      const codeLines = h.lines
        .map((line) => {
          let cls = 'ctx';
          if (line.startsWith('@@')) cls = 'hdr';
          else if (line.startsWith('+')) cls = 'add';
          else if (line.startsWith('-')) cls = 'del';
          return `<div class="line ${cls}">${escapeHtml(line)}</div>`;
        })
        .join('');
      return `<div class="hunk">
        <label class="hunk-bar"><input type="checkbox" class="hcb" value="${h.index}" checked> <strong>Chunk #${h.index + 1}</strong> <span>${escapeHtml(h.header)}</span></label>
        <pre>${codeLines}</pre>
      </div>`;
    })
    .join('');

  return `<!DOCTYPE html>
<html lang="${getLocale() === 'zh' ? 'zh-CN' : 'en'}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 16px; margin: 0; font-size: 13px; }
  h2 { margin: 0 0 12px; font-size: 15px; }
  .hunk { border: 1px solid var(--vscode-panel-border); border-radius: 4px; margin-bottom: 12px; overflow: hidden; }
  .hunk-bar { display: flex; align-items: center; gap: 8px; padding: 6px 10px; background: var(--vscode-sideBarSectionHeader-background); cursor: pointer; font-size: 12px; }
  pre { margin: 0; padding: 6px 0; font-family: var(--vscode-editor-font-family); font-size: 12px; overflow-x: auto; }
  .line { padding: 0 10px; white-space: pre; }
  .line.hdr { color: var(--vscode-textLink-foreground); background: rgba(100,150,255,0.08); }
  .line.add { background: rgba(46, 160, 67, 0.2); }
  .line.del { background: rgba(248, 81, 73, 0.2); }
  textarea { width: 100%; box-sizing: border-box; min-height: 64px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border); padding: 8px; font-family: var(--vscode-editor-font-family); }
  .footer { display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px; }
  button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 6px 14px; border-radius: 3px; cursor: pointer; }
  button.sec { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: none; padding: 6px 14px; border-radius: 3px; cursor: pointer; }
</style>
</head>
<body>
  <h2>Partial / Chunk Commit — ${escapeHtml(relPath)}</h2>
  ${hunksHtml}
  <textarea id="msg" placeholder="${escapeHtml(messages.hunkMessagePlaceholder)}"></textarea>
  <div class="footer">
    <button class="sec" id="cancel">Cancel</button>
    <button class="primary" id="commit">Commit Selected Chunks</button>
  </div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  function doCommit() {
    const selected = Array.from(document.querySelectorAll('.hcb:checked')).map(el => Number(el.value));
    vscode.postMessage({ type: 'commit', selected, message: document.getElementById('msg').value });
  }
  document.getElementById('cancel').addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
  document.getElementById('commit').addEventListener('click', doCommit);
  document.getElementById('msg').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') doCommit();
  });
</script>
</body>
</html>`;
}

module.exports = {
  openPartialCommitDialog,
};
