'use strict';

const vscode = require('vscode');
const { getNonce, shortSha } = require('../util');
const { runGit } = require('../git/cli');

const SEP = '\x00';
const FIELD = '\x1f';

function escapeHtml(text) {
  return String(text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Parse `git log --format=%x00%H%x1f%an%x1f%aI%x1f%s -L<start>,<end>:<path>` output.
 * Each commit block starts with the NUL separator, then the header fields, then the diff.
 */
function parseSelectionHistory(stdout) {
  const commits = [];
  const blocks = String(stdout || '').split(SEP);
  for (const block of blocks) {
    if (!block.trim()) continue;
    const lines = block.split('\n');
    const header = lines.shift() || '';
    const parts = header.split(FIELD);
    const sha = (parts[0] || '').trim();
    if (!/^[0-9a-f]{7,40}$/i.test(sha)) continue;
    commits.push({
      id: commits.length,
      sha,
      author: parts[1] || '',
      date: parts[2] || '',
      subject: parts.slice(3).join(FIELD),
      diff: lines.join('\n'),
    });
  }
  return commits;
}

async function openSelectionHistory(repo, relPath, start, end) {
  const res = await runGit(
    repo.root,
    ['log', `--format=%x00%H${FIELD}%an${FIELD}%aI${FIELD}%s`, `-L${start},${end}:${relPath}`],
    { allowNonZero: true }
  );
  if (res.code !== 0) {
    vscode.window.showErrorMessage(`IDEA Git: unable to read selection history for ${relPath} (${res.stderr.trim() || 'git log failed'}).`);
    return;
  }
  const commits = parseSelectionHistory(res.stdout);
  if (!commits.length) {
    vscode.window.showInformationMessage('IDEA Git: no history for the selected lines.');
    return;
  }

  const panel = vscode.window.createWebviewPanel(
    'ideaGit.selectionHistory',
    `History for Selection — ${relPath}:${start}-${end}`,
    vscode.ViewColumn.Active,
    { enableScripts: true }
  );
  const nonce = getNonce();
  const data = JSON.stringify(commits).replace(/</g, '\\u003c');
  panel.webview.html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'"><style>
  body{margin:0;font:12px var(--vscode-font-family);color:var(--vscode-foreground);background:var(--vscode-editor-background);overflow:hidden}.wrap{display:grid;grid-template-columns:310px 1fr;height:100vh}.commits{overflow:auto;border-right:1px solid var(--vscode-panel-border)}.commit{padding:9px 12px;border-bottom:1px solid var(--vscode-panel-border);cursor:pointer}.commit:hover,.commit.sel{background:var(--vscode-list-activeSelectionBackground)}.meta{color:var(--vscode-descriptionForeground);margin-top:4px}pre{margin:0;padding:14px;overflow:auto;white-space:pre-wrap;font:12px var(--vscode-editor-font-family)}.add{color:var(--vscode-gitDecoration-addedResourceForeground)}.del{color:var(--vscode-gitDecoration-deletedResourceForeground)}.hunk{color:var(--vscode-textLink-foreground)}.empty{padding:24px;color:var(--vscode-descriptionForeground)}
  </style></head><body><div class="wrap"><div class="commits" id="commits"></div><pre id="diff"></pre></div><script nonce="${nonce}">
  const commits=${data};let selected=0;const list=document.getElementById('commits'),diff=document.getElementById('diff');
  function paint(){list.innerHTML='';commits.forEach((c,i)=>{const el=document.createElement('div');el.className='commit '+(i===selected?'sel':'');const title=document.createElement('div');title.textContent=c.subject;const meta=document.createElement('div');meta.className='meta';meta.textContent=c.sha.slice(0,8)+' · '+c.author+' · '+c.date.slice(0,10);el.append(title,meta);el.onclick=()=>{selected=i;paint()};list.appendChild(el)});diff.innerHTML='';const c=commits[selected];if(!c){diff.textContent='No history for this selection';return}for(const line of c.diff.split('\\n')){const row=document.createElement('div');row.textContent=line;row.className=line.startsWith('+')?'add':line.startsWith('-')?'del':line.startsWith('@@')?'hunk':'';diff.appendChild(row)}}paint();
  </script></body></html>`;
}

module.exports = { openSelectionHistory, escapeHtml, parseSelectionHistory };
